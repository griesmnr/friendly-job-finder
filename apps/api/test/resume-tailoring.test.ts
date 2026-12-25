import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { createAnthropicClientProvider } from "../src/integrations/anthropic/client.js";
import type { AnthropicMessagesClient } from "../src/integrations/anthropic/client.js";
import type { AiUsageEvent, UsageRecorder } from "../src/integrations/anthropic/usage.js";
import { buildTailoringAiDependencies } from "../src/integrations/anthropic/wiring.js";
import {
  DEFAULT_TAILORING_LENGTH_PERCENT,
  MAX_JOB_DESCRIPTION_CHARS,
  MAX_TAILORING_OUTPUT_TOKENS,
  MAX_TAILORING_SUGGESTIONS,
  type RawTailoringChange,
  type ResumeParagraph,
  TAILORING_LENGTH_FLOOR_CHARS,
  TAILORING_MODEL,
  TAILORING_PREAMBLE,
  TAILORING_SCHEMA,
  type TailoringAnalysis,
  TailoringError,
  type TailoringGap,
  type TailoringInput,
  type TailoringLengthConstraint,
  type TailoringReplaceSuggestion,
  type TailoringSuggestion,
  buildTailoringPayload,
  composeTailoringReason,
  createClaudeTailoringSuggester,
  disabledTailoringSuggester,
  maxReplacementChars,
  parseTailoringGaps,
  parseTailoringResponse,
  resolveTailoringSuggestions,
} from "../src/resumes/tailoring.js";

// --------------------------------------------------------------------------
// Tailoring suggestions (ticket ee665fb): the AI call that turns a job
// description plus a resume into discrete, individually approvable wording
// changes.
//
// NO NETWORK AND NO SPEND. Every Anthropic interaction goes through a
// hand-written fake of AnthropicMessagesClient -- same pattern as
// test/applybot-field-mapper.test.ts and test/resume-analysis.test.ts --
// and test/setup/no-live-anthropic.ts makes a live request impossible
// anyway. The live measurement lives in
// scripts/eval-tailoring-suggestions.ts behind --live, like
// scripts/eval-resume-titles.ts.
//
// What this file is about, in order: the REQUEST (including what is
// deliberately not in it), ANCHOR RESOLUTION (the safety-critical part --
// requested vs. actual anchors, and refusing rather than guessing), the
// LENGTH CONSTRAINT actually biting, reply failures, and the feature label
// the call records under.
// --------------------------------------------------------------------------

type BetaMessage = Anthropic.Beta.Messages.BetaMessage;
type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

function message(
  content: BetaMessage["content"],
  overrides: Partial<BetaMessage> = {},
): BetaMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: TAILORING_MODEL,
    content,
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: {
      input_tokens: 4100,
      output_tokens: 900,
      cache_creation_input_tokens: 2200,
      cache_read_input_tokens: 0,
    },
    ...overrides,
  } as unknown as BetaMessage;
}

function textReply(payload: unknown, overrides: Partial<BetaMessage> = {}): BetaMessage {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return message([{ type: "text", text, citations: null }] as BetaMessage["content"], overrides);
}

function fakeClient(reply: BetaMessage | Error) {
  const calls: CreateParams[] = [];
  const client: AnthropicMessagesClient = {
    beta: {
      messages: {
        async create(params) {
          calls.push(params);
          if (reply instanceof Error) throw reply;
          return reply;
        },
      },
    },
  };
  return { client, calls };
}

/**
 * A small hand-written resume with the shapes that matter here: a heading,
 * two bullets of prose, a blank spacer paragraph, and -- deliberately --
 * TWO paragraphs with identical text, which is the ambiguity case.
 * Paragraph indices are non-contiguous on purpose: they are the caller's
 * own `<w:p>` positions, not this list's array positions.
 */
const PARAGRAPHS: ResumeParagraph[] = [
  { part: "word/document.xml", paragraphIndex: 3, text: "Senior Software Engineer" },
  {
    part: "word/document.xml",
    paragraphIndex: 4,
    text: "Built and operated the billing service that handles every customer invoice.",
  },
  { part: "word/document.xml", paragraphIndex: 5, text: "   " },
  {
    part: "word/document.xml",
    paragraphIndex: 6,
    text: "Mentored engineers and ran the on-call rotation.",
  },
  {
    part: "word/document.xml",
    paragraphIndex: 9,
    text: "Mentored engineers and ran the on-call rotation.",
  },
];

const JOB_DESCRIPTION = "We need a backend engineer who has owned payments infrastructure.";

function input(overrides: Partial<TailoringInput> = {}): TailoringInput {
  return {
    jobDescription: JOB_DESCRIPTION,
    paragraphs: PARAGRAPHS,
    lengthConstraint: { mode: "unbounded" },
    ...overrides,
  };
}

/**
 * The replace branch of RawTailoringChange. Ticket 63dc09e made that type a
 * union discriminated on `operation`, so a factory or literal that builds a
 * replacement has to say which branch it is -- otherwise `.replacementText`
 * is not a property of the declared type and the whole object is assignable
 * to neither branch.
 */
type RawReplaceChange = Extract<RawTailoringChange, { operation: "replace" }>;

/**
 * Narrows a resolved suggestion to the replace branch, for the tests below
 * that are about replacements. Throws rather than casting: `operation` is
 * always set on the resolver's OUTPUT (see resolveTailoringSuggestions'
 * final mapping), so this never fires -- and if it ever did, the resolver
 * handing back an insertion where a replacement was expected is exactly the
 * thing worth failing loudly on.
 */
function replacement(suggestion: TailoringSuggestion): TailoringReplaceSuggestion {
  if (suggestion.operation !== "replace") {
    throw new Error(`expected a replacement, got ${suggestion.operation}`);
  }
  return suggestion;
}

/** A model change naming paragraph 4, which is the unambiguous bullet. */
function billingChange(overrides: Partial<RawReplaceChange> = {}): RawReplaceChange {
  return {
    operation: "replace",
    part: "word/document.xml",
    paragraphIndex: 4,
    originalText: "Built and operated the billing service that handles every customer invoice.",
    replacementText: "Owned the payments and billing service behind every customer invoice.",
    reason: "Names payments, which this posting asks for.",
    ...overrides,
  };
}

describe("the request", () => {
  it("sends the stable preamble as its own cached block and the resume as handles", async () => {
    const { client, calls } = fakeClient(textReply({ changes: [] }));
    await createClaudeTailoringSuggester(client).suggest(input());

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.model).toBe(TAILORING_MODEL);
    expect(call.max_tokens).toBe(MAX_TAILORING_OUTPUT_TOKENS);
    expect(call.output_config?.format).toEqual({
      type: "json_schema",
      schema: TAILORING_SCHEMA,
    });
    // Rewriting someone's own sentences without inventing anything is the
    // judgment call in this app; this is the one site that raises effort.
    expect(call.output_config?.effort).toBe("high");

    const blocks = call.messages[0].content as {
      type: string;
      text: string;
      cache_control?: unknown;
    }[];
    expect(blocks[0].text).toBe(TAILORING_PREAMBLE);
    expect(blocks[0].cache_control).toEqual({ type: "ephemeral" });
    // Everything per-call is in the second block, so the first stays
    // byte-identical and the cache breakpoint is worth having.
    expect(blocks[1].cache_control).toBeUndefined();
    expect(blocks[1].text).toContain(JOB_DESCRIPTION);
    // The paragraph handles the .docx step will need, as sent.
    expect(blocks[1].text).toContain('"paragraphIndex":9');
    expect(blocks[1].text).toContain('"part":"word/document.xml"');
    // NEW BYTES, ADDED DELIBERATELY (ticket 90717d2): the model is now told
    // which paragraphs end a section, so it can avoid anchoring an insertion
    // where it would be relocated onto a paragraph it is also rewording --
    // see resolveTailoringSuggestions' PHASE 2 comment for what happens when
    // it does not. None of PARAGRAPHS ends a section, so the explanation
    // block is present but the per-paragraph field it describes is not --
    // proving the field really is omit-when-false, not written as `false`
    // on every entry (see buildTailoringPayload's own test below for the
    // `true` case).
    expect(blocks[1].text).toContain("=== SECTIONS ===");
    expect(blocks[1].text).toContain("`endsSection: true`");
    // The JSON-quoted key (what a paragraph payload entry would carry) is
    // absent -- only the prose explanation's backtick-quoted mention is
    // present -- which is the omit-when-false contract working.
    expect(blocks[1].text).not.toContain('"endsSection"');
  });

  it("asks the SHIPPING question unless a caller hands it a different one (ticket 338136c)", async () => {
    // THE ABLATION SEAM, pinned from both sides. 338136c needed to send the
    // same resume and posting under prompts differing in exactly one
    // instruction -- otherwise "which constraint suppresses insertions" is
    // five readings of one prompt and no evidence -- and the only honest way
    // to do that was to let its harness replace the question rather than
    // reimplement the call and measure a copy of it.
    //
    // WHAT MUST STAY TRUE IS THAT NO PRODUCTION PATH CAN REACH IT. The
    // default is checked above (blocks[0].text === TAILORING_PREAMBLE, and
    // the format === TAILORING_SCHEMA); this checks that passing an EMPTY
    // override is the same as passing none, so an options object threaded
    // through by a future caller cannot silently blank the prompt, and that
    // a real override reaches the wire -- a seam that quietly ignored its
    // argument would have made every variant in that ablation read
    // "identical to baseline".
    const empty = fakeClient(textReply({ changes: [] }));
    await createClaudeTailoringSuggester(empty.client, {}).suggest(input());
    const emptyBlocks = empty.calls[0].messages[0].content as { text: string }[];
    expect(emptyBlocks[0].text).toBe(TAILORING_PREAMBLE);
    expect(empty.calls[0].output_config?.format).toEqual({
      type: "json_schema",
      schema: TAILORING_SCHEMA,
    });

    const overridden = fakeClient(textReply({ changes: [] }));
    const schema = { type: "object", properties: {}, additionalProperties: false };
    await createClaudeTailoringSuggester(overridden.client, {
      preamble: "ABLATION PREAMBLE",
      schema,
    }).suggest(input());
    const overriddenBlocks = overridden.calls[0].messages[0].content as {
      text: string;
      cache_control?: unknown;
    }[];
    expect(overriddenBlocks[0].text).toBe("ABLATION PREAMBLE");
    // Still its own cached block: a variant is byte-stable across its own
    // runs, so the breakpoint is worth exactly as much as it is normally.
    expect(overriddenBlocks[0].cache_control).toEqual({ type: "ephemeral" });
    // And the per-call block is untouched by the override -- the resume and
    // the posting are the controlled half of the experiment.
    expect(overriddenBlocks[1].text).toContain(JOB_DESCRIPTION);
    expect(overridden.calls[0].output_config?.format).toEqual({
      type: "json_schema",
      schema,
    });
  });

  it("asks for no score of any kind -- neither the schema nor the prompt allows one", () => {
    // Scope-out: the epic's "81% to 91%" is measured by re-scoring the
    // tailored file, never asserted by the model about its own work.
    const schema = JSON.stringify(TAILORING_SCHEMA);
    expect(schema).not.toMatch(/score|percent|improve[md]/i);
    expect(TAILORING_SCHEMA.properties.changes.items.additionalProperties).toBe(false);
    expect(TAILORING_PREAMBLE).toContain("DO NOT SCORE ANYTHING");
    // THE TRUTHFULNESS RULE'S SCOPE VERB, pinned because insertion is the
    // thing most likely to erode it and because it already eroded once:
    // 63dc09e's first draft widened "says" to "evidences", which licensed a
    // conclusion the resume supports but never makes ("Senior Engineer" plus
    // "mentored four engineers" -> "led the team's engineering practice") and
    // licensed attaching a skills-list language to a job that never
    // mentioned it. Neither is a title, metric or tool, so the prohibition
    // list below does not catch them -- only the verb does. Its fable
    // reviewer caught it; Nicole could not have, because invented content
    // reads as BETTER tailoring, not worse.
    //
    // TICKET 726b31c NARROWED THAT VERB'S SCOPE TO REPLACEMENTS AND DID NOT
    // SOFTEN IT. Nicole's decision on epic 491aaa0: an insertion may say what
    // the resume does not say, a replacement may not, and the approval click
    // is the truth check.
    //
    // BE EXACT ABOUT WHAT SURVIVED, because an earlier version of this comment
    // said "word for word" and that was an overstatement its opus review
    // caught. BYTE-PINNED, by sha256 in the test below: the scope verb, the
    // prohibition list, the re-weighting sentence, and the two clause
    // HEADINGS. NOT byte-identical: each clause's example prose, which had to
    // be re-pointed at a replacement -- 027e184's read '"Built the ingestion
    // services in Python" under a role whose bullets never mentioned Python',
    // which describes an insertion, and the clause now governs replacements.
    // What is unchanged is which two things are forbidden and of whom; what
    // changed is which operation they govern, which the dedicated test below
    // checks structurally rather than by substring.
    expect(TAILORING_PREAMBLE).toContain("Only ever RE-WORD what");
    expect(TAILORING_PREAMBLE).toContain("the resume already SAYS");
    expect(TAILORING_PREAMBLE).not.toMatch(/evidences elsewhere|resume already shows/);
    // An insertion's source has to be CHECKABLE on the approval card, not
    // asserted: the only place the model can point is `reason`.
    expect(TAILORING_PREAMBLE).toContain("`reason` names that paragraph");
    expect(TAILORING_SCHEMA.properties.changes.items.properties.reason.description).toContain(
      "name the paragraph of this resume whose content the new line re-words",
    );
    expect(TAILORING_PREAMBLE).toContain(
      "STATE A CONCLUSION THE RESUME SUPPORTS BUT DOES NOT MAKE",
    );
    expect(TAILORING_PREAMBLE).toContain(
      "ATTACH A SKILL, TOOL OR RESPONSIBILITY TO A ROLE OR PERIOD",
    );
    // And no example that recommends DUPLICATION: under stands-alone, lifting
    // a detail out of a crowded bullet onto its own line risks leaving it in
    // both places whenever only the insertion is approved -- a separate
    // replace that also removes it from the original is never guaranteed to
    // be approved too. (This used to also rest on "never drop" keeping the
    // original bullet unchanged either way; that half of the premise is gone,
    // but stands-alone alone still carries the conclusion.)
    expect(TAILORING_PREAMBLE).not.toMatch(/crowded bullet/);
    // THE SCHEMA NOW MODELS AN INSERTION, and this is the line that used to
    // assert it must not (Nicole, 2026-12-17: substitution only). She
    // reversed that herself on 2026-12-23 -- "if the tailoring is going to
    // pull its weight, we have to allow insertion" -- once the engine had
    // been validated on two real resumes (ticket 63dc09e). The SCORE ban
    // above is untouched and is still checked on the same string: the model
    // may now name an ACTION, and still may not assert an OUTCOME.
    expect(schema).toMatch(/"insert_after"/);
    expect(schema).toMatch(/"insertedText"/);
  });

  // ------------------------------------------------------------------
  // TICKET 726b31c: AN INSERTION MAY REACH; A REPLACEMENT MAY NOT.
  //
  // Nicole's decision, recorded on epic 491aaa0 and quoted in the ticket:
  // "You might want to allow them to include technologies that they didn't
  // specifically mention. Sometimes people don't go back and mention all
  // their technologies because it would really bog down the resume." And on
  // the card shape: "I think we'll keep it my way for now. For the reasons
  // you stated, the approval process becoming the truthiness check."
  //
  // THESE TESTS EXIST BECAUSE THE PROMPT TEXT IS THE FEATURE. The permission
  // is one half of this ticket and the half that must NOT drift is the other:
  // a replacement is still only ever a re-wording. The scoping is checked by
  // OFFSET ORDER inside the section rather than by substring, because a
  // substring says a sentence is present and says nothing about which
  // operation's paragraph it is sitting in -- and that distinction is the
  // whole change.
  // ------------------------------------------------------------------
  describe("TRUTHFULNESS after 726b31c", () => {
    /**
     * The section, cut out by its own unique header and the start of the next
     * one. CLAUDE.md's RTK section records the exact false negative this
     * avoids: a search for "TRUTHFULNESS" finds the FORWARD REFERENCE ("See
     * TRUTHFULNESS below") that appears thousands of bytes earlier, so the
     * anchor is the full unique line.
     */
    const header = "TRUTHFULNESS -- the rule that matters most";
    const nextSection = "\n\nWHAT NOT TO TOUCH";
    const start = TAILORING_PREAMBLE.indexOf(header);
    const section = TAILORING_PREAMBLE.slice(
      start,
      TAILORING_PREAMBLE.indexOf(nextSection, start + header.length),
    );

    it("cut the section out of the right place -- the control for every test below", () => {
      // Without this the tests below could all be running against an empty
      // string, and every `not.toContain` would pass for the wrong reason.
      expect(start).toBeGreaterThan(-1);
      expect(TAILORING_PREAMBLE.indexOf(header)).toBe(TAILORING_PREAMBLE.lastIndexOf(header));
      // The forward reference really is earlier in the file than the header.
      // This is the trap, asserted so nobody re-introduces a word-anchored
      // search believing it would have been safe.
      const forwardRef = TAILORING_PREAMBLE.indexOf("See TRUTHFULNESS below");
      expect(forwardRef).toBeGreaterThan(-1);
      expect(forwardRef).toBeLessThan(start);
      expect(section.length).toBeGreaterThan(2000);
      expect(section).not.toContain("WHAT NOT TO TOUCH");
    });

    it("says an insertion may reach and a replacement may not, in those words", () => {
      expect(section).toContain("THE TWO OPERATIONS ARE GOVERNED DIFFERENTLY HERE");
      expect(section).toContain(
        "SO AN INSERTION MAY SAY WHAT THE RESUME DOES NOT SAY. A REPLACEMENT MAY NOT.",
      );
      // The reason the permission is not a licence to invent: a resume omits
      // true things, so a card naming one is a question, not an assertion.
      expect(section).toContain("LEAVES TRUE THINGS OUT");
    });

    it("permits a CATEGORY and never a DEGREE", () => {
      // Nicole accepted this caveat explicitly: "'Drift' is the wrong thing
      // to build a rule on, because it has no floor. A model told 'drift a
      // little' reads license ... Permit a CATEGORY, not a DEGREE."
      expect(section).toContain("THERE IS NO SUCH THING AS REACHING A LITTLE");
      // And no hedge anywhere else in the section. The one sentence that
      // contains the words "A LITTLE" is the one FORBIDDING the degree
      // reading, so it comes out before the scan -- stated here rather than
      // hidden in a regex, because a test that silently excluded it would be
      // the kind of blind instrument CLAUDE.md warns about.
      const antiDegree = "THERE IS NO SUCH THING AS REACHING A LITTLE.";
      expect(section).toContain(antiDegree);
      const withoutAntiDegree = section.replace(antiDegree, "");
      expect(withoutAntiDegree).not.toMatch(
        /\ba little\b|\bsomewhat\b|where reasonable|\bslightly\b|within reason|\bmodest\b|\bmildly\b|to a degree|\bas far as\b/i,
      );
      // 63dc09e's softening vocabulary, still banned.
      expect(section).not.toMatch(/evidences elsewhere|resume already shows/);
    });

    it("names the two categories an insertion may reach into, including an unnamed technology", () => {
      expect(section).toContain("A CONCLUSION THIS RESUME SUPPORTS BUT DOES NOT STATE");
      expect(section).toContain(
        "A SKILL, TOOL, TECHNOLOGY OR RESPONSIBILITY THIS RESUME DOES NOT ATTACH TO THAT ROLE",
      );
      // Her actual ask, and the part a narrower reading would have dropped:
      // a technology the resume does not mention AT ALL, not merely one it
      // fails to attach to this role. "my friend was reminded that he did
      // actually use it. People forget that they have used things."
      expect(section).toContain("INCLUDING ONE IT DOES NOT NAME ANYWHERE");
    });

    it("keeps BOTH clauses forbidden for a replacement, and scopes them there by position", () => {
      const replacementPart = section.indexOf("A REPLACEMENT RE-WORDS, AND THAT IS ALL IT DOES");
      const insertionPart = section.indexOf("AN INSERTION MAY REACH, AND THESE ARE THE CATEGORIES");
      const bothPart = section.indexOf(
        "STILL FORBIDDEN, IN AN INSERTION EXACTLY AS IN A REPLACEMENT",
      );
      expect(replacementPart).toBeGreaterThan(-1);
      expect(insertionPart).toBeGreaterThan(replacementPart);
      expect(bothPart).toBeGreaterThan(insertionPart);

      // THE TWO PROHIBITIONS 63dc09e's review added live in the REPLACEMENT
      // part and nowhere else. If either drifted into the insertion part, the
      // half that must not move would have moved.
      for (const clause of [
        "STATE A CONCLUSION THE RESUME SUPPORTS BUT DOES NOT MAKE",
        "ATTACH A SKILL, TOOL OR RESPONSIBILITY TO A ROLE OR PERIOD THE RESUME NEVER ATTACHED IT",
      ]) {
        const at = section.indexOf(clause);
        expect(at).toBeGreaterThan(replacementPart);
        expect(at).toBeLessThan(insertionPart);
        expect(at).toBe(section.lastIndexOf(clause));
      }
      // And the full prohibition list governs the replacement, not the
      // insertion: it sits between the replacement heading and the insertion
      // heading too.
      const list = section.indexOf("Never introduce an employer, job title, date, duration,");
      expect(list).toBeGreaterThan(replacementPart);
      expect(list).toBeLessThan(insertionPart);
      expect(section).toContain("Two further things a REPLACEMENT must never do");
      expect(section).toContain("what a replacement says has to be what that paragraph already");
    });

    it("keeps the facts nobody can be reminded of forbidden for BOTH operations", () => {
      // The ticket's line: the difference is "a conclusion the resume
      // supports" versus "a fact the resume does not support", and Nicole's
      // test for it is whether they can stand behind it in the room.
      const bothPart = section.slice(
        section.indexOf("STILL FORBIDDEN, IN AN INSERTION EXACTLY AS IN A REPLACEMENT"),
      );
      for (const forbidden of [
        "An employer",
        "a job title",
        "a date",
        "a duration",
        "a team size",
        "a number",
        "a metric",
        "an outcome",
        "a certification",
        "a degree",
        "an award",
      ]) {
        expect(bothPart).toContain(forbidden);
      }
      expect(bothPart).toContain(
        "THE TEST, FOR EVERY LINE OF THIS SECTION, IS WHETHER THEY CAN STAND BEHIND IT IN THE ROOM",
      );
    });

    it("requires the reaching card to SAY it reaches -- in the prompt and in the schema", () => {
      // This is what keeps "the approval process becoming the truthiness
      // check" from being a click on a finished-looking assertion: the user
      // has to be able to tell, from the card, that they are confirming
      // something rather than reading their own resume back.
      expect(section).toContain("`reason` SAYS WHERE IT CAME FROM AND HOW FAR IT WENT");
      expect(section).toContain("`reason` SAYS SO IN PLAIN WORDS");
      expect(section).toContain("that the resume does not state this");
      expect(TAILORING_SCHEMA.properties.changes.items.properties.reason.description).toContain(
        "say so in plain words and name the work that prompted it",
      );
      // The card stays an ORDINARY suggestion. Nicole declined a
      // question-shaped card: "I think we'll keep it my way for now." So the
      // inserted TEXT is the resume's own sentence and the question lives in
      // `reason` -- which also means no hedging inside the bullet.
      expect(section).toContain("IT IS STILL AN ORDINARY SUGGESTION");
      expect(section).toContain("Do not address the user inside the inserted text");
      // And it still has to start from something in this resume, which is
      // what separates reaching from inventing.
      expect(section).toContain("IT STARTS FROM SOMETHING IN THIS RESUME");
    });

    it("leaves the prohibitions it did not change byte-identical, by sha256", () => {
      // CLAUDE.md: anchor on a full unique line, and run a positive control
      // scoped to the thing being scanned. The digests are 027e184's, taken
      // from `main` before this ticket touched the file.
      const digest = (text: string): string =>
        createHash("sha256").update(text, "utf8").digest("hex");

      const unchanged: Array<[string, string]> = [
        // The scope verb 63dc09e eroded and its review restored.
        [
          "Only ever RE-WORD what\nthe resume already SAYS",
          "49de68cbf8f1e3be9393c1743a0bfd7a7c3d3e320b4ca1d3a316b77a2e947804",
        ],
        // The prohibition list, which 726b31c scoped to replacements and did
        // not edit a character of.
        [
          [
            "Never introduce an employer, job title, date, duration,",
            "team size, metric, number, tool, language, certification, degree or achievement that is",
            "not already in the resume.",
          ].join("\n"),
          "40cde8536caead27d2098c6c329ab98b59aea7cb6747769c81849bacb0781831",
        ],
        [
          [
            "Re-weighting, naming the same work in the posting's vocabulary, and leading",
            "with the most relevant part of a sentence are all fine; adding a fact is not.",
          ].join("\n"),
          "acc06eee8ca362d4fb319b4e050882c0813311597af874de7022e164c0587138",
        ],
        [
          "STATE A CONCLUSION THE RESUME SUPPORTS BUT DOES NOT MAKE",
          "86aa6c57096ca409bec974381d8aab8a9912f17218c5605bb4cfce8544723fbb",
        ],
        [
          "ATTACH A SKILL, TOOL OR RESPONSIBILITY TO A ROLE OR PERIOD THE RESUME NEVER ATTACHED IT",
          "9626c6b2a45954d8a358abef2c401075f758f53a4459a78c271395be62a37136",
        ],
      ];
      for (const [text, sha] of unchanged) {
        // Present, unique, and byte-for-byte what 027e184 shipped.
        expect(section).toContain(text);
        expect(section.indexOf(text)).toBe(section.lastIndexOf(text));
        expect(digest(text)).toBe(sha);
      }

      // THE CONTROL, scoped to exactly what is being scanned: the same
      // comparison run against a one-character edit of each pinned string
      // must FAIL. Without it, every digest above could be a digest of
      // whatever happens to be there, and the assertions would read green for
      // a section that had been rewritten. CLAUDE.md has three instances in
      // one day of a null result being reported as a clean one.
      for (const [text, sha] of unchanged) {
        // Both mutations must actually change the string -- a no-op edit
        // would make this control pass for the reason it is meant to catch.
        // (`.replace("a", "A")` was the first attempt and IS a no-op on the
        // all-caps clause headings, which the suite caught immediately.)
        expect(`${text} `).not.toBe(text);
        expect(text.slice(0, -1)).not.toBe(text);
        expect(digest(`${text} `)).not.toBe(sha);
        expect(digest(text.slice(0, -1))).not.toBe(sha);
      }
    });
  });

  // ------------------------------------------------------------------
  // TICKET a04c2fa: AN ANCHOR HAS A PRICE, AND SAYING SO IS A PREFERENCE.
  //
  // 726b31c let insertions reach and it worked -- nine insertions in four
  // runs against zero in four -- but requirements-acted-on did not rise, and
  // one run fell by one. The mechanism, verified from that ticket's artifact:
  // the run anchored an insertion on paragraph 11, paragraph 11 is the
  // `runbooks` requirement's ONLY evidence, and ANCHORING's rule 3 is one
  // change per paragraph whichever kind the change is -- so `runbooks` never
  // got its rename. 338136c's substitution did not disappear when insertions
  // started reaching; it MOVED from the source paragraph to the anchor.
  //
  // Paragraph 9 was a free anchor in that same run. The model had a costless
  // choice and nothing in the prompt told it an anchor costs anything.
  //
  // WHY THESE TESTS PIN "PREFERENCE" AS HARD AS THEY PIN THE TWO CONDITIONS:
  // a prohibition would block a legitimate insertion outright, which is the
  // worse failure, and 338136c's rule cuts both ways -- fewer insertions at a
  // higher acted-on count is a worse result, not a better one. The block is
  // in ANCHORING and NOT in TRUTHFULNESS: 726b31c settled that section, it is
  // byte-pinned above, and anchor choice is not a truthfulness question.
  // ------------------------------------------------------------------
  describe("the anchor preference added by a04c2fa", () => {
    const header = "WHICH ANCHOR TO PICK WHEN MORE THAN ONE WOULD WORK";
    const truthfulnessHeader = "TRUTHFULNESS -- the rule that matters most";
    const start = TAILORING_PREAMBLE.indexOf(header);
    const block = TAILORING_PREAMBLE.slice(
      start,
      TAILORING_PREAMBLE.indexOf(`\n\n${truthfulnessHeader}`, start),
    );

    it("cut the block out of the right place -- the control for every test below", () => {
      // Without this every `toContain` below could be running against the
      // whole preamble and every `not.toMatch` against an empty string.
      expect(start).toBeGreaterThan(-1);
      expect(start).toBe(TAILORING_PREAMBLE.lastIndexOf(header));
      expect(block.length).toBeGreaterThan(600);
      expect(block).not.toContain("TRUTHFULNESS");
    });

    it("sits in ANCHORING, after the rule that creates the cost and before TRUTHFULNESS", () => {
      // The preference only makes sense downstream of the rule that makes an
      // anchor expensive, and it is deliberately NOT inside the section
      // 726b31c settled. Checked by OFFSET because a substring says a
      // sentence is present and says nothing about where it is sitting.
      const anchoring = TAILORING_PREAMBLE.indexOf("ANCHORING -- the part that must be exact");
      const onePerParagraph = TAILORING_PREAMBLE.indexOf("3. One change per paragraph at most");
      const truthfulness = TAILORING_PREAMBLE.indexOf(truthfulnessHeader);
      expect(anchoring).toBeGreaterThan(-1);
      expect(onePerParagraph).toBeGreaterThan(anchoring);
      expect(start).toBeGreaterThan(onePerParagraph);
      expect(start).toBeLessThan(truthfulness);
    });

    it("names BOTH things that make an anchor expensive, and the mechanism behind them", () => {
      // The second condition is the one 726b31c's loss turned on: #11 was not
      // being reworded, it was `runbooks`' only evidence.
      expect(block).toContain("YOU ARE ALREADY RE-WORDING IT");
      expect(block).toContain(
        "IT IS THE ONLY PLACE THIS RESUME SAYS SOMETHING THIS POSTING ASKS FOR",
      );
      // And the mechanism, not just the instruction: a model told WHY an
      // anchor costs something can apply it to a resume this fixture is not.
      expect(block).toContain("Anchoring SPENDS that paragraph's one change");
      expect(block).toContain("only one change on it is kept");
    });

    it("is a PREFERENCE and never a prohibition", () => {
      // THE HALF THAT MUST NOT DRIFT. A prohibition here would trade
      // 726b31c's measured gain -- insertions that reach -- for a metric, and
      // 338136c's rule forbids exactly that trade in both directions.
      expect(block).toContain("PREFER THE ANCHOR THAT COSTS THE LEAST");
      expect(block).toContain("THIS IS A PREFERENCE, NOT A RULE");
      expect(block).toContain("it never means adding less");
      // The escape hatch itself: an expensive anchor is still usable when it
      // is the only one in the right role.
      expect(block).toContain("anchor there and write the line");
      // And no prohibition vocabulary anywhere in it.
      expect(block).not.toMatch(
        /never anchor|do not anchor|must not anchor|may not anchor|avoid anchoring|forbidden/i,
      );
    });
  });

  it("drops whitespace-only paragraphs but keeps every surviving index as its own", () => {
    const payload = buildTailoringPayload(PARAGRAPHS, { mode: "unbounded" });
    expect(payload.map((entry) => entry.paragraphIndex)).toEqual([3, 4, 6, 9]);
    expect(payload.every((entry) => entry.maxReplacementChars === undefined)).toBe(true);
    // None of PARAGRAPHS ends a section, and the field is absent rather than
    // written as `false` on every entry -- same posture as
    // `maxReplacementChars`. See the next test for the `true` case.
    expect(payload.every((entry) => entry.endsSection === undefined)).toBe(true);
  });

  it("surfaces endsSection on the paragraph that carries it, and nowhere else (ticket 90717d2)", () => {
    const withSection: ResumeParagraph[] = [
      ...PARAGRAPHS,
      {
        part: "word/document.xml",
        paragraphIndex: 11,
        text: "Mentored four engineers through promotion.",
        endsSection: true,
      },
    ];
    const payload = buildTailoringPayload(withSection, { mode: "unbounded" });
    const bySection = new Map(payload.map((entry) => [entry.paragraphIndex, entry.endsSection]));
    expect(bySection.get(11)).toBe(true);
    // Every other surviving paragraph still omits the field.
    expect(bySection.get(3)).toBeUndefined();
    expect(bySection.get(4)).toBeUndefined();
    expect(bySection.get(6)).toBeUndefined();
    expect(bySection.get(9)).toBeUndefined();
  });

  it("truncates a scraped job description rather than paying for all of it", async () => {
    const { client, calls } = fakeClient(textReply({ changes: [] }));
    await createClaudeTailoringSuggester(client).suggest(
      input({ jobDescription: "x".repeat(MAX_JOB_DESCRIPTION_CHARS + 500) }),
    );
    const suffix = (calls[0].messages[0].content as { text: string }[])[1].text;
    expect(suffix).toContain("[truncated]");
    expect(suffix).not.toContain("x".repeat(MAX_JOB_DESCRIPTION_CHARS + 1));
  });

  it("spends nothing when there is nothing to tailor, or no key at all", async () => {
    const empty = fakeClient(textReply({ changes: [] }));
    await expect(
      createClaudeTailoringSuggester(empty.client).suggest(
        input({ paragraphs: [{ part: "word/document.xml", paragraphIndex: 0, text: "  " }] }),
      ),
    ).resolves.toEqual({ status: "skipped", reason: "empty_resume" });

    const noJob = fakeClient(textReply({ changes: [] }));
    await expect(
      createClaudeTailoringSuggester(noJob.client).suggest(input({ jobDescription: "\n " })),
    ).resolves.toEqual({ status: "skipped", reason: "empty_job_description" });

    expect(empty.calls).toHaveLength(0);
    expect(noJob.calls).toHaveLength(0);
    await expect(disabledTailoringSuggester.suggest(input())).resolves.toEqual({
      status: "skipped",
      reason: "disabled",
    });
  });
});

describe("anchoring: requested vs. actual", () => {
  it("anchors a well-formed change to the paragraph it names, with OUR text as the expected text", () => {
    // The model quoted the paragraph with stray whitespace -- close
    // enough to identify it, not close enough to be what the engine
    // compares against.
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [billingChange({ originalText: `  ${billingChange().originalText} ` })],
      input(),
    );

    expect(refusals).toEqual([]);
    expect(suggestions).toHaveLength(1);
    const [suggestion] = suggestions;
    expect(suggestion.operation).toBe("replace");
    expect(suggestion.placement).toBe("as_requested");
    expect(suggestion.suggestionId).toBe("word/document.xml#4");
    expect(suggestion.actualAnchor).toEqual({
      part: "word/document.xml",
      paragraphIndex: 4,
      expectedText: PARAGRAPHS[1].text,
    });
    // The requested anchor is kept verbatim, model quotation included.
    expect(suggestion.requestedAnchor.expectedText).toBe(`  ${billingChange().originalText} `);
  });

  it("relocates a change whose index is wrong, flags it, and keeps BOTH anchors", () => {
    // Nicole, 2026-12-17: a change that cannot go exactly where asked goes
    // nearby and is FLAGGED -- never dropped, never moved silently.
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [billingChange({ paragraphIndex: 7 })],
      input(),
    );

    expect(refusals).toEqual([]);
    expect(suggestions).toHaveLength(1);
    const [suggestion] = suggestions;
    expect(suggestion.placement).toBe("relocated");
    expect(suggestion.requestedAnchor.paragraphIndex).toBe(7);
    expect(suggestion.actualAnchor.paragraphIndex).toBe(4);
    // The id follows the ACTUAL anchor: an approval identifies the
    // paragraph that will be edited, not the one the model misnamed.
    expect(suggestion.suggestionId).toBe("word/document.xml#4");
  });

  it("REFUSES rather than guessing when the quoted text matches two paragraphs", () => {
    // This is spike 1's worst finding (out/4-text-boxes.unscoped.docx): a
    // text match with several sites, the first one taken, a change the
    // user never approved in a file that opens perfectly.
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [
        billingChange({
          paragraphIndex: 8,
          originalText: "Mentored engineers and ran the on-call rotation.",
        }),
      ],
      input(),
    );

    expect(suggestions).toEqual([]);
    expect(refusals).toEqual([
      {
        reason: "ambiguous_anchor",
        requestedAnchor: {
          part: "word/document.xml",
          paragraphIndex: 8,
          expectedText: "Mentored engineers and ran the on-call rotation.",
        },
      },
    ]);
  });

  it("still anchors one of two identical paragraphs when the index itself is right", () => {
    // Ambiguity is only a problem when the ADDRESS does not resolve. With
    // a matching index the positional anchor settles it, which is the
    // whole reason the schema carries both halves.
    const { suggestions } = resolveTailoringSuggestions(
      [
        billingChange({
          paragraphIndex: 9,
          originalText: "Mentored engineers and ran the on-call rotation.",
        }),
      ],
      input(),
    );
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].placement).toBe("as_requested");
    expect(suggestions[0].actualAnchor.paragraphIndex).toBe(9);
  });

  it("refuses an anchor that resolves to nothing we sent, by text or by part", () => {
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [
        billingChange({ originalText: "A sentence that is not in this resume." }),
        billingChange({ part: "word/header1.xml" }),
        // A blank paragraph was never sent, so a change to it is
        // unresolvable rather than silently applied to a spacer.
        billingChange({ paragraphIndex: 5, originalText: "   " }),
      ],
      input(),
    );

    expect(suggestions).toEqual([]);
    expect(refusals.map((refusal) => refusal.reason)).toEqual([
      "unresolvable_anchor",
      "unknown_part",
      "unresolvable_anchor",
    ]);
  });

  it("keeps the first change to a paragraph and refuses a second, so every suggestion stands alone", () => {
    // Two edits to one paragraph cannot both be approved independently --
    // approving both is undefined, and Nicole approves each one on its own.
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [billingChange(), billingChange({ replacementText: "Owned payments end to end." })],
      input(),
    );
    expect(suggestions).toHaveLength(1);
    expect(replacement(suggestions[0]).replacementText).toBe(billingChange().replacementText);
    expect(refusals.map((refusal) => refusal.reason)).toEqual(["duplicate_anchor"]);
  });

  it("refuses a replacement that would delete the paragraph or change nothing", () => {
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [
        billingChange({ replacementText: "   " }),
        billingChange({
          paragraphIndex: 6,
          originalText: "Mentored engineers and ran the on-call rotation.",
          replacementText: " Mentored engineers and ran the on-call rotation. ",
        }),
      ],
      input(),
    );
    expect(suggestions).toEqual([]);
    expect(refusals.map((refusal) => refusal.reason)).toEqual(["empty_replacement", "no_change"]);
  });

  it("caps the approval queue, refusing the overflow rather than cutting it silently", () => {
    const many: ResumeParagraph[] = Array.from(
      { length: MAX_TAILORING_SUGGESTIONS + 2 },
      (_, i) => ({
        part: "word/document.xml",
        paragraphIndex: i,
        text: `Original sentence number ${i} about delivery work.`,
      }),
    );
    const changes: RawReplaceChange[] = many.map((paragraph) => ({
      operation: "replace",
      part: paragraph.part,
      paragraphIndex: paragraph.paragraphIndex,
      originalText: paragraph.text,
      replacementText: `Rewritten sentence ${paragraph.paragraphIndex}.`,
      reason: "r",
    }));
    const { suggestions, refusals } = resolveTailoringSuggestions(
      changes,
      input({ paragraphs: many }),
    );
    expect(suggestions).toHaveLength(MAX_TAILORING_SUGGESTIONS);
    expect(refusals.map((refusal) => refusal.reason)).toEqual(["over_limit", "over_limit"]);
  });

  describe("reword-the-penultimate-bullet plus add-after-the-last-bullet (ticket 90717d2)", () => {
    // A ONE-SECTION-PER-JOB RESUME, invented for this test -- Nicole's own
    // resume has this shape, which is why the collision below was probed
    // from her side rather than found in a fixture. The last bullet carries
    // the section break (`endsSection: true`), same as docx-insertion.test's
    // "a section-ending anchor" describe block one level down in the real
    // .docx -- this file stays at the ResumeParagraph level because the
    // defect and its fix are both in resolution, not in the writer.
    const JOB_SECTION: ResumeParagraph[] = [
      { part: "word/document.xml", paragraphIndex: 0, text: "Senior Platform Engineer" },
      {
        part: "word/document.xml",
        paragraphIndex: 1,
        text: "Owned the billing reconciliation service.",
      },
      { part: "word/document.xml", paragraphIndex: 2, text: "Cut nightly batch time in half." },
      {
        part: "word/document.xml",
        paragraphIndex: 3,
        text: "Mentored four engineers through promotion.",
        endsSection: true,
      },
    ];

    const rewordPenultimate: RawTailoringChange = {
      operation: "replace",
      part: "word/document.xml",
      paragraphIndex: 2,
      originalText: "Cut nightly batch time in half.",
      replacementText: "Cut nightly batch processing time in half across three services.",
      reason: "Names the batch work this posting asks about.",
    };
    const addAfterLast: RawTailoringChange = {
      operation: "insert_after",
      part: "word/document.xml",
      paragraphIndex: 3,
      originalText: "Mentored four engineers through promotion.",
      insertedText: "Built the on-call rotation that cut weekend pages by a third.",
      reason: "Adds on-call ownership, which this posting asks for.",
    };

    // THE COLLISION: `addAfterLast` is anchored on paragraph 3, which ends
    // the section, so the engine relocates it one bullet earlier (ccec216
    // Q2) -- onto paragraph 2, which `rewordPenultimate` already claims.
    // Before this ticket, whichever change the model happened to list FIRST
    // kept paragraph 2 and the other came back `duplicate_anchor` -- so the
    // two orderings below gave different answers for the same two changes.
    //
    // THE RULE THIS TICKET ADOPTS: a change that asked for paragraph 2
    // directly outranks one that only arrived there by relocation, in
    // EITHER order. `rewordPenultimate` keeps it; `addAfterLast` is refused.
    // See resolveTailoringSuggestions' PHASE 2 comment for the full
    // argument, including what this does NOT make deterministic.
    it("keeps the reword and refuses the insertion when the reword is listed first", () => {
      const { suggestions, refusals } = resolveTailoringSuggestions(
        [rewordPenultimate, addAfterLast],
        input({ paragraphs: JOB_SECTION }),
      );
      expect(suggestions).toHaveLength(1);
      expect(suggestions[0].operation).toBe("replace");
      expect(suggestions[0].suggestionId).toBe("word/document.xml#2");
      expect(refusals).toEqual([
        {
          reason: "duplicate_anchor",
          requestedAnchor: {
            part: "word/document.xml",
            paragraphIndex: 3,
            expectedText: "Mentored four engineers through promotion.",
          },
        },
      ]);
    });

    it("keeps the SAME reword and refuses the SAME insertion when the insertion is listed first", () => {
      // Same two changes, opposite array order -- this is the measurement
      // from the ticket ([insert, replace] used to refuse the replace
      // instead). The outcome below must be identical to the test above.
      const { suggestions, refusals } = resolveTailoringSuggestions(
        [addAfterLast, rewordPenultimate],
        input({ paragraphs: JOB_SECTION }),
      );
      expect(suggestions).toHaveLength(1);
      expect(suggestions[0].operation).toBe("replace");
      expect(suggestions[0].suggestionId).toBe("word/document.xml#2");
      expect(refusals).toEqual([
        {
          reason: "duplicate_anchor",
          requestedAnchor: {
            part: "word/document.xml",
            paragraphIndex: 3,
            expectedText: "Mentored four engineers through promotion.",
          },
        },
      ]);
    });
  });

  describe("the headline rule, pinned directly (F1 of 90717d2's review)", () => {
    // Mutating `const pool = asRequested.length > 0 ? asRequested : viable;`
    // to `const pool = viable;` left the describe block above fully green,
    // because section-end relocation always moves an insertion BACKWARD, so
    // its requested index is always larger than its target's -- the
    // paragraphIndex tie-break alone already picked the right winner there,
    // for the wrong reason. This scenario does not go through section
    // relocation at all: it forces a TEXT relocation FORWARD, so the only
    // thing that can make `B` win is the as_requested-beats-relocated rule
    // itself.
    //
    // A: requests paragraph 0, but quotes paragraph 5's text -- the text
    // match is unique, so it resolves (relocated) to paragraph 5.
    // B: requests paragraph 5 directly, quoting paragraph 5's own text --
    // resolves as_requested, at paragraph 5.
    // Both claim suggestionId "...#5". Under the real rule, B's direct claim
    // wins in EITHER order. Under the mutant (no as_requested preference,
    // smallest requested paragraphIndex wins outright), A's requested index
    // (0) beats B's (5), so A wins instead -- in EITHER order, which is
    // exactly backwards from what shipped.
    const FORWARD_RELOCATION_PARAGRAPHS: ResumeParagraph[] = [
      { part: "word/document.xml", paragraphIndex: 0, text: "Owned the support rotation." },
      { part: "word/document.xml", paragraphIndex: 5, text: "Drove the Q3 roadmap review." },
    ];
    const textRelocatesForward: RawTailoringChange = {
      operation: "replace",
      part: "word/document.xml",
      paragraphIndex: 0,
      // Does not match paragraph 0's own text, but uniquely matches
      // paragraph 5's -- a text relocation FORWARD, the opposite direction
      // from every section-end relocation in this module.
      originalText: "Drove the Q3 roadmap review.",
      replacementText: "A's rewrite -- must NOT survive.",
      reason: "r",
    };
    const asRequestedAtFive: RawTailoringChange = {
      operation: "replace",
      part: "word/document.xml",
      paragraphIndex: 5,
      originalText: "Drove the Q3 roadmap review.",
      replacementText: "B's rewrite -- must survive.",
      reason: "r",
    };

    it("keeps the direct request (B) and refuses the forward-relocated one (A), reword-first order", () => {
      const { suggestions, refusals } = resolveTailoringSuggestions(
        [textRelocatesForward, asRequestedAtFive],
        input({ paragraphs: FORWARD_RELOCATION_PARAGRAPHS }),
      );
      expect(suggestions).toHaveLength(1);
      expect(replacement(suggestions[0]).replacementText).toBe("B's rewrite -- must survive.");
      expect(suggestions[0].placement).toBe("as_requested");
      expect(suggestions[0].suggestionId).toBe("word/document.xml#5");
      expect(refusals).toEqual([
        {
          reason: "duplicate_anchor",
          requestedAnchor: {
            part: "word/document.xml",
            paragraphIndex: 0,
            expectedText: "Drove the Q3 roadmap review.",
          },
        },
      ]);
    });

    it("keeps the SAME direct request (B) in the opposite order", () => {
      // Same two changes, array order flipped. The mutant described above
      // is order-independent in the wrong direction -- it keeps A in BOTH
      // orders -- so simply checking "both orders agree" would not catch it.
      // This test only passes when the SURVIVOR is B, not merely when the
      // two orders agree with each other.
      const { suggestions, refusals } = resolveTailoringSuggestions(
        [asRequestedAtFive, textRelocatesForward],
        input({ paragraphs: FORWARD_RELOCATION_PARAGRAPHS }),
      );
      expect(suggestions).toHaveLength(1);
      expect(replacement(suggestions[0]).replacementText).toBe("B's rewrite -- must survive.");
      expect(suggestions[0].placement).toBe("as_requested");
      expect(suggestions[0].suggestionId).toBe("word/document.xml#5");
      expect(refusals).toEqual([
        {
          reason: "duplicate_anchor",
          requestedAnchor: {
            part: "word/document.xml",
            paragraphIndex: 0,
            expectedText: "Drove the Q3 roadmap review.",
          },
        },
      ]);
    });
  });

  describe("a failing contender must not cost the slot it never really claimed (F2 of 90717d2's review)", () => {
    // Mutating `indices.filter((index) => resolvedByIndex[index]?.contentOk
    // === true)` to `indices.slice()` also left every existing test green:
    // without this guard, a change that is DOOMED anyway (empty, no-op, or
    // too long) still occupies a seat in the duplicate vote, and can cost
    // the ANCHOR to a change that would otherwise have succeeded there.
    //
    // Paragraph 2 ends the section. `emptyReplace` targets paragraph 1
    // directly but with a blank replacement (refused `empty_replacement` on
    // its own, regardless of anyone else). `insertAfterSectionEnd` targets
    // paragraph 2, which relocates it back to paragraph 1 -- same
    // suggestionId as `emptyReplace`, and a perfectly good insertion on its
    // own. The real engine must keep the insertion; the mutant drops it too,
    // because it lets `emptyReplace`'s mere PRESENCE at paragraph 1 win the
    // duplicate vote (as_requested beats relocated) and marks the insertion
    // `duplicate_anchor` -- even though `emptyReplace` was never going to
    // produce a suggestion at all.
    const SECTION_WITH_EMPTY_REWORD: ResumeParagraph[] = [
      { part: "word/document.xml", paragraphIndex: 0, text: "Senior Infrastructure Engineer" },
      { part: "word/document.xml", paragraphIndex: 1, text: "Reduced deploy time by half." },
      {
        part: "word/document.xml",
        paragraphIndex: 2,
        text: "Closed out the migration project.",
        endsSection: true,
      },
    ];
    const emptyReplace: RawTailoringChange = {
      operation: "replace",
      part: "word/document.xml",
      paragraphIndex: 1,
      originalText: "Reduced deploy time by half.",
      replacementText: "   ",
      reason: "r",
    };
    const insertAfterSectionEnd: RawTailoringChange = {
      operation: "insert_after",
      part: "word/document.xml",
      paragraphIndex: 2,
      originalText: "Closed out the migration project.",
      insertedText: "Mentored two new hires through onboarding.",
      reason: "r",
    };

    it("keeps the good relocated insertion beside the empty-replacement refusal, reword-first order", () => {
      const { suggestions, refusals } = resolveTailoringSuggestions(
        [emptyReplace, insertAfterSectionEnd],
        input({ paragraphs: SECTION_WITH_EMPTY_REWORD }),
      );
      expect(suggestions).toHaveLength(1);
      expect(suggestions[0].operation).toBe("insert_after");
      expect(suggestions[0].placement).toBe("relocated");
      expect(suggestions[0].actualAnchor.paragraphIndex).toBe(1);
      expect(refusals).toEqual([
        {
          reason: "empty_replacement",
          requestedAnchor: {
            part: "word/document.xml",
            paragraphIndex: 1,
            expectedText: "Reduced deploy time by half.",
          },
        },
      ]);
    });

    it("keeps the SAME good insertion in the opposite order", () => {
      const { suggestions, refusals } = resolveTailoringSuggestions(
        [insertAfterSectionEnd, emptyReplace],
        input({ paragraphs: SECTION_WITH_EMPTY_REWORD }),
      );
      expect(suggestions).toHaveLength(1);
      expect(suggestions[0].operation).toBe("insert_after");
      expect(suggestions[0].placement).toBe("relocated");
      expect(suggestions[0].actualAnchor.paragraphIndex).toBe(1);
      expect(refusals).toEqual([
        {
          reason: "empty_replacement",
          requestedAnchor: {
            part: "word/document.xml",
            paragraphIndex: 1,
            expectedText: "Reduced deploy time by half.",
          },
        },
      ]);
    });
  });
});

describe("the length constraint", () => {
  const tight: TailoringLengthConstraint = { mode: "within_percent", percent: 5 };

  it("gives every paragraph its own character budget in the prompt", () => {
    const payload = buildTailoringPayload(PARAGRAPHS, tight);
    const original = PARAGRAPHS[1].text.length;
    // TAILORING_LENGTH_FLOOR_CHARS (ticket 76375b3) wins here: this
    // paragraph is short enough that +5% alone (a few characters) is below
    // the floor, so the floor is what the prompt actually states.
    expect(payload[1].maxReplacementChars).toBe(
      Math.max(Math.floor(original * 1.05), original + TAILORING_LENGTH_FLOOR_CHARS),
    );
    // percent: 0 is this type's own documented exact promise -- "never
    // longer than the original" -- and the floor must not override it.
    expect(maxReplacementChars(100, { mode: "within_percent", percent: 0 })).toBe(100);
    expect(maxReplacementChars(100, { mode: "unbounded" })).toBeNull();
    // A negative percent is clamped, not honoured: a tight rerun must not
    // become a refuse-everything run.
    expect(maxReplacementChars(100, { mode: "within_percent", percent: -50 })).toBe(100);
  });

  it("measurably produces shorter replacements: the same reply, bounded, keeps only the short ones", () => {
    // The acceptance criterion, measured rather than asserted. One reply,
    // two modes: the long rewrite survives unbounded and is refused when
    // bounded, so the mean kept replacement length drops.
    const longer = billingChange({
      replacementText:
        "Owned, built and operated the payments and billing infrastructure that handles every single customer invoice end to end.",
    });
    const shorter = billingChange({
      paragraphIndex: 6,
      originalText: "Mentored engineers and ran the on-call rotation.",
      replacementText: "Mentored engineers; ran on-call.",
    });
    const mean = (constraint: TailoringLengthConstraint): number => {
      const { suggestions } = resolveTailoringSuggestions(
        [longer, shorter],
        input({ lengthConstraint: constraint }),
      );
      return (
        suggestions.reduce(
          (total, suggestion) => total + replacement(suggestion).replacementText.length,
          0,
        ) / suggestions.length
      );
    };

    const unboundedMean = mean({ mode: "unbounded" });
    const boundedMean = mean(tight);
    expect(boundedMean).toBeLessThan(unboundedMean);

    const bounded = resolveTailoringSuggestions(
      [longer, shorter],
      input({ lengthConstraint: tight }),
    );
    expect(bounded.suggestions.map((suggestion) => suggestion.suggestionId)).toEqual([
      "word/document.xml#6",
    ]);
    expect(bounded.refusals).toEqual([
      {
        reason: "too_long",
        requestedAnchor: {
          part: "word/document.xml",
          paragraphIndex: 4,
          expectedText: longer.originalText,
        },
      },
    ]);
    // Every kept replacement is within its own paragraph's budget -- the
    // code check, not just the prompt's request.
    for (const suggestion of bounded.suggestions) {
      expect(replacement(suggestion).replacementText.length).toBeLessThanOrEqual(
        maxReplacementChars(suggestion.actualAnchor.expectedText.length, tight) ?? 0,
      );
    }
  });

  it("tells the model the mode it is in, because the budget alone is not an instruction", async () => {
    const { client, calls } = fakeClient(textReply({ changes: [] }));
    await createClaudeTailoringSuggester(client).suggest(input({ lengthConstraint: tight }));
    const suffix = (calls[0].messages[0].content as { text: string }[])[1].text;
    expect(suffix).toContain("LENGTH IS CONSTRAINED");
    expect(suffix).toContain("maxReplacementChars");

    const loose = fakeClient(textReply({ changes: [] }));
    await createClaudeTailoringSuggester(loose.client).suggest(input());
    const looseSuffix = (loose.calls[0].messages[0].content as { text: string }[])[1].text;
    expect(looseSuffix).not.toContain("LENGTH IS CONSTRAINED");
  });

  // TICKET 76375b3: the percentage alone mis-scales at the short end, so a
  // short skills-like line could not gain even one keyword at +40%. These
  // two tests are the acceptance criterion -- a short line can now gain one
  // keyword, and a long line's behaviour at the same +40% is unchanged.

  it("lets a short skills-like line gain one keyword, which the percentage alone would have refused", () => {
    // 40 characters -- in the same short-skills-line range as the 48-char
    // fixture that drove this ticket. Adding one keyword this way (a new
    // comma-list item) costs the keyword's own length plus ", " (2 chars),
    // the same idiom measured in TAILORING_LENGTH_FLOOR_CHARS's comment.
    const original = "Python, SQL, Tableau, Excel, PowerPoint.";
    const withKeyword = "Python, SQL, Tableau, Excel, PowerPoint, Kubernetes orchestration.";

    // Confirms this is actually the scenario the ticket is about: the
    // percentage alone (no floor) refuses it, but the floor admits it.
    const percentOnlyBudget = Math.floor(
      original.length * (1 + DEFAULT_TAILORING_LENGTH_PERCENT / 100),
    );
    expect(withKeyword.length).toBeGreaterThan(percentOnlyBudget);
    expect(withKeyword.length).toBeLessThanOrEqual(original.length + TAILORING_LENGTH_FLOOR_CHARS);

    const change: RawTailoringChange = {
      operation: "replace",
      part: "word/document.xml",
      paragraphIndex: 26,
      originalText: original,
      replacementText: withKeyword,
      reason: "Names Kubernetes, which this posting asks for.",
    };
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [change],
      input({
        paragraphs: [{ part: "word/document.xml", paragraphIndex: 26, text: original }],
        lengthConstraint: { mode: "within_percent", percent: DEFAULT_TAILORING_LENGTH_PERCENT },
      }),
    );
    expect(refusals).toEqual([]);
    expect(suggestions).toHaveLength(1);
    expect(replacement(suggestions[0]).replacementText).toBe(withKeyword);
  });

  it("leaves a long bullet's budget at exactly the percentage -- the floor never raises it", () => {
    // ~149 characters -- long enough that 40% headroom alone already
    // exceeds TAILORING_LENGTH_FLOOR_CHARS (len > floor/0.4 = 75), so the
    // floor is not the larger term and must not change this boundary at all.
    const original =
      "Owned the on-call rotation for every service in the payments pipeline and drove the quarterly failover drills that kept the team ready for an outage.";
    expect(original.length).toBeGreaterThan(75);
    const budget = maxReplacementChars(original.length, {
      mode: "within_percent",
      percent: DEFAULT_TAILORING_LENGTH_PERCENT,
    });
    // Unchanged from pure floor(150 * 1.4) -- the floor plays no part here.
    expect(budget).toBe(Math.floor(original.length * 1.4));
    expect(budget).toBeGreaterThan(original.length + TAILORING_LENGTH_FLOOR_CHARS);

    const makeChange = (replacementText: string): RawTailoringChange => ({
      operation: "replace",
      part: "word/document.xml",
      paragraphIndex: 8,
      originalText: original,
      replacementText,
      reason: "Fixture change.",
    });
    const paragraphs: ResumeParagraph[] = [
      { part: "word/document.xml", paragraphIndex: 8, text: original },
    ];
    const constraint: TailoringLengthConstraint = {
      mode: "within_percent",
      percent: DEFAULT_TAILORING_LENGTH_PERCENT,
    };

    // Exactly at the budget: kept.
    const atBudget = "x".repeat(budget as number);
    const { suggestions: keptSuggestions, refusals: keptRefusals } = resolveTailoringSuggestions(
      [makeChange(atBudget)],
      input({ paragraphs, lengthConstraint: constraint }),
    );
    expect(keptRefusals).toEqual([]);
    expect(keptSuggestions).toHaveLength(1);

    // One character over: refused, exactly as it was before this ticket.
    const overBudget = "x".repeat((budget as number) + 1);
    const { suggestions: refusedSuggestions, refusals: tooLongRefusals } =
      resolveTailoringSuggestions(
        [makeChange(overBudget)],
        input({ paragraphs, lengthConstraint: constraint }),
      );
    expect(refusedSuggestions).toEqual([]);
    expect(tooLongRefusals.map((refusal) => refusal.reason)).toEqual(["too_long"]);
  });

  // Pins the CLAIM, not the choice: TAILORING_LENGTH_FLOOR_CHARS's own
  // comment promises a bullet in the 120-200 character range (the range
  // DEFAULT_TAILORING_LENGTH_PERCENT's layout-risk argument was sized
  // against) is "completely unaffected" by the floor. That is only true
  // while `floor <= 0.4 * 120 = 48` -- above 48 the floor would start
  // winning inside that exact range, silently reopening the layout risk
  // the percentage argument was sized to bound. The rest of this file
  // already pins the chosen value tightly from both sides (28-30, via the
  // SKILLS-line fixture and the "tooLong: 1" count), so this assertion is
  // not there to protect 30 -- it is there so a future re-measurement that
  // proposes, say, 60 fails HERE, with an explanation, instead of only
  // failing a differently-named test with no floor in its title.
  it("keeps the floor inside the range its own comment promises is unaffected", () => {
    expect(TAILORING_LENGTH_FLOOR_CHARS).toBeLessThanOrEqual(48);
  });
});

describe("a reply that cannot be used", () => {
  it("throws a fixed reason code for every unusable reply, and never echoes model text", () => {
    const cases: [BetaMessage, TailoringError["reason"]][] = [
      [
        // This used to send `category: "other"`, which the SDK's
        // BetaRefusalStopDetails does not declare -- and the category IS
        // read (parseTailoringResponse passes it to TailoringError). The
        // value is irrelevant to this case, which asserts the reason code
        // alone, so it is now a real category with the rest of the shape
        // filled in rather than asserted away.
        textReply(
          { changes: [] },
          {
            stop_reason: "refusal",
            stop_details: {
              type: "refusal",
              category: "cyber",
              explanation: null,
              fallback_credit_token: null,
              fallback_has_prefill_claim: null,
              recommended_model: null,
            },
          },
        ),
        "refusal",
      ],
      [textReply({ changes: [] }, { stop_reason: "max_tokens" }), "max_tokens"],
      [textReply("   "), "no_text"],
      [textReply("not json at all"), "invalid_json"],
      [textReply([1, 2]), "invalid_shape"],
      [textReply({ changes: {} }), "invalid_shape"],
      [textReply({ changes: [{ part: 1 }] }), "invalid_shape"],
      [textReply({ changes: [{ ...billingChange(), paragraphIndex: 4.5 }] }), "invalid_shape"],
      [textReply({ changes: [{ ...billingChange(), replacementText: 42 }] }), "invalid_shape"],
    ];
    for (const [reply, reason] of cases) {
      try {
        parseTailoringResponse(reply);
        expect.unreachable(`expected ${reason}`);
      } catch (error) {
        expect(error).toBeInstanceOf(TailoringError);
        expect((error as TailoringError).reason).toBe(reason);
      }
    }
  });

  it("reads the text AFTER a server-side fallback block, not the declined attempt", () => {
    const reply = message([
      { type: "fallback" },
      { type: "text", text: JSON.stringify({ changes: [billingChange()] }), citations: null },
    ] as unknown as BetaMessage["content"]);
    expect(parseTailoringResponse(reply).changes).toHaveLength(1);
  });

  it("still reads a change whose reply omitted `operation`, from its text field alone", () => {
    // PARSER COVERAGE THIS FILE USED TO HAVE ONLY BY ACCIDENT. Every fixture
    // here omitted `operation` until ticket 9ca9c30 typechecked test/ and
    // RawTailoringChange's discriminated union required it, so each of the
    // parse tests above was silently also a test of the absent-label path.
    // That path is deliberate -- see parseTailoringResponse's "THE TEXT FIELD
    // DECIDES, AND `operation` MAY ONLY AGREE WITH IT" -- so it gets a test
    // of its own rather than going back to being a side effect of a
    // fixture's shape.
    const { operation: _dropped, ...withoutOperation } = billingChange();
    const [change] = parseTailoringResponse(textReply({ changes: [withoutOperation] })).changes;
    expect(change.operation).toBe("replace");
    expect(Object.keys(change).sort()).toEqual([
      "operation",
      "originalText",
      "paragraphIndex",
      "part",
      "reason",
      "replacementText",
    ]);
  });

  it("ignores any extra field a reply carries, including a score it was told not to send", () => {
    const [change] = parseTailoringResponse(
      textReply({
        // `operation` is no longer an extra field -- it is read (ticket
        // 63dc09e) -- so the extras here are a score it was told not to
        // send and a positional hint the shape has never had.
        changes: [{ ...billingChange(), projectedScore: 91, insertAfterIndex: 4 }],
      }),
    ).changes;
    expect(Object.keys(change).sort()).toEqual([
      "operation",
      "originalText",
      "paragraphIndex",
      "part",
      "reason",
      "replacementText",
    ]);
  });
});

// --------------------------------------------------------------------------
// THE POSITIONING (ticket 7bc03a9).
//
// WHAT THESE TESTS PROVE AND WHAT THEY DO NOT. They prove the SHAPE: that
// the schema asks for a positioning before it asks for any change, that the
// preamble contains the instruction and still contains the independence
// rule, and that the parser and the outcome carry the field through without
// ever discarding a usable suggestion set over it. They prove NOTHING about
// whether the live model actually picks one position and holds it, or
// whether domain fit moves -- a prompt is not testable by assertion. That
// measurement is scripts/eval-tailoring-suggestions.ts, run --live.
// --------------------------------------------------------------------------
describe("the positioning", () => {
  it("asks for the position BEFORE any change, and requires it", () => {
    // Property ORDER is the only ordering lever we have -- but do NOT
    // overstate it, as an earlier version of this comment did. The
    // structured-output docs say nothing about key emission order and JSON
    // objects are unordered, so schema-order emission is a strong tendency,
    // not a contract (fable review of 7bc03a9 checked the live docs).
    // Separately, this model runs adaptive thinking at effort "high", so
    // the positioning is decided before any output token regardless of
    // where the key sits. What ordering buys is that the LABEL CONDITIONS
    // THE CHANGE TEXT THAT FOLLOWS, rather than being a summary written
    // after twelve decisions were already made. That is real and modest.
    // Worth keeping and worth pinning; not worth calling the mechanism.
    // THE ORDER NOW HAS FOUR MORE FIELDS IN FRONT OF IT (ticket 67fb8ba):
    // the positioning is still chosen before any change is written, and is
    // now chosen AFTER the gap analysis rather than first of everything --
    // which is the point of that ticket, since a position chosen before
    // anyone asked what the resume lacks is a position chosen about the
    // paragraphs that happen to be there. The full order is pinned in the
    // "the gap step" block below.
    expect(Object.keys(TAILORING_SCHEMA.properties).indexOf("positioning")).toBeLessThan(
      Object.keys(TAILORING_SCHEMA.properties).indexOf("changes"),
    );
    expect(TAILORING_SCHEMA.required).toContain("positioning");
    expect(TAILORING_SCHEMA.required).toContain("changes");
    // Still no score, with a second top-level field in the schema (the
    // guard above re-runs against the new shape). The insertion half of
    // this assertion moved to the test above when ticket 63dc09e lifted
    // that ban.
    const schema = JSON.stringify(TAILORING_SCHEMA);
    expect(schema).not.toMatch(/score|percent|improve[md]/i);
  });

  it("tells the model to choose one position and write every change to serve it", () => {
    expect(TAILORING_PREAMBLE).toContain("DECIDE THE POSITIONING FIRST");
    expect(TAILORING_PREAMBLE).toContain("decide what this posting wants this person to be");
    // The named failure mode this instruction exists to replace.
    expect(TAILORING_PREAMBLE).toContain("Do not pick a different emphasis for");
  });

  it("does NOT relax the independence rule in order to add a shared direction", () => {
    // THE CONSTRAINT THAT MUST NOT MOVE. "Serve one story" must never
    // become "these changes only make sense together": the user approves
    // each change individually and may approve any subset, so a change that
    // needs another one is unapprovable. The original rule, verbatim:
    expect(TAILORING_PREAMBLE).toContain("Never write two changes that only");
    expect(TAILORING_PREAMBLE).toContain(
      "never refer to another change, and never rely on a change being approved.",
    );
    // And the new section restates it in its own terms rather than leaving
    // the reader to reconcile two sections, naming the exact distinction:
    // a direction every change points in, not a plan they carry out.
    expect(TAILORING_PREAMBLE).toContain("EVERY CHANGE STILL STANDS COMPLETELY ALONE");
    expect(TAILORING_PREAMBLE).toContain("never a plan the changes carry out");
    expect(TAILORING_PREAMBLE).toContain("may not refer to");
    // Approving a subset must weaken the lean, never break the document.
    expect(TAILORING_PREAMBLE).toContain("Approving half of them");
  });

  it("carries the chosen position through the parser and into the outcome", async () => {
    const { client } = fakeClient(
      textReply({
        positioning: "  Backend specialist with payments ownership  ",
        changes: [billingChange()],
      }),
    );
    const outcome = await createClaudeTailoringSuggester(client).suggest(input());
    expect(outcome.status).toBe("suggested");
    if (outcome.status !== "suggested") return;
    expect(outcome.positioning).toBe("Backend specialist with payments ownership");
    // It changed nothing about anchoring: the suggestion is resolved
    // exactly as it is without a positioning.
    expect(outcome.suggestions).toHaveLength(1);
    expect(outcome.suggestions[0].suggestionId).toBe("word/document.xml#4");
  });

  it("never throws away a usable suggestion set over a missing or unusable label", () => {
    // A caption is worth less than the most expensive call in the app.
    // Missing, blank and wrong-typed all degrade to null -- not to
    // invalid_shape, which would discard twelve approvable changes.
    for (const positioning of [undefined, "", "   ", 7, { label: "backend" }, null]) {
      const reply = parseTailoringResponse(textReply({ positioning, changes: [billingChange()] }));
      expect(reply.positioning).toBeNull();
      expect(reply.changes).toHaveLength(1);
    }
  });
});

describe("usage recording", () => {
  function recordingProvider() {
    const events: AiUsageEvent[] = [];
    const recorder: UsageRecorder = {
      record(event) {
        events.push(event);
      },
    };
    const { client, calls } = fakeClient(textReply({ changes: [billingChange()] }));
    return { events, calls, provider: createAnthropicClientProvider(client, recorder) };
  }

  it("records the call as `resume_tailoring`, through the production wiring", async () => {
    const { events, provider } = recordingProvider();
    const { tailoringSuggester } = buildTailoringAiDependencies(provider);

    const outcome = await tailoringSuggester.suggest(input());
    expect(outcome.status).toBe("suggested");
    expect(events).toHaveLength(1);
    expect(events[0].feature).toBe("resume_tailoring");
    expect(events[0].outcome).toBe("ok");
    // The most expensive per-action call in the app: the token fields are
    // the point of recording it at all (epic cc203ca).
    expect(events[0].inputTokens).toBe(4100);
    expect(events[0].outputTokens).toBe(900);
    expect(events[0].cacheCreationInputTokens).toBe(2200);
  });

  it("records nothing and calls nothing when ANTHROPIC_API_KEY is unset", async () => {
    const { tailoringSuggester } = buildTailoringAiDependencies(null);
    await expect(tailoringSuggester.suggest(input())).resolves.toEqual({
      status: "skipped",
      reason: "disabled",
    });
  });
});

// --------------------------------------------------------------------------
// THE GAP STEP AND THE TWO CAPS (ticket 67fb8ba).
//
// WHAT THESE TESTS PROVE AND WHAT THEY DO NOT, said first because the last
// agent to report a measurement on this feature was caught comparing two
// hand-authored fixtures and calling it a quality result.
//
// THEY PROVE: the shape (the schema asks what the resume LACKS, in sequence,
// before any change), that the preamble mandates the sequence and carries
// Nicole's own instructions across, that the gap a change names reaches the
// user on that change's `reason`, that an unusable gap block never costs a
// paid suggestion set, and -- arithmetically -- which of ONE hand-authored
// reply's changes survive the resolver at the old ceiling and at the new one.
//
// THEY PROVE NOTHING about whether the live model finds better gaps, writes
// better changes, or scores higher. A prompt is not testable by assertion;
// every number below is a property of THIS FIXTURE and of the code, and the
// only honest before/after on quality is ticket 35868e6 with the real
// scorer, on a real posting.
// --------------------------------------------------------------------------
describe("the gap step", () => {
  /** A listed gap, as the model would report it. */
  const gap = (requirement: string): TailoringGap => ({
    requirement,
    priority: "high",
    whyItMatters: "This posting names it first.",
  });

  /**
   * THE REPLY'S OWN ANALYSIS. A label on a card is only ever written when it
   * matches something in here -- see composeTailoringReason.
   */
  const ANALYSIS: TailoringAnalysis = {
    gaps: [gap("idempotent payment APIs"), gap("settlement reconciliation")],
    positioning: "Payments owner",
  };

  it("asks what the resume LACKS, in sequence, before it asks for one change", () => {
    // Nicole's prompt-2 sequence as a schema: role intent -> how the resume
    // reads today -> what is missing -> the chosen position -> the minimum
    // plan -> only then the changes. Property order is a strong tendency
    // rather than a contract (see the positioning block above); what it buys
    // is that the changes are written against a gap list that already
    // exists, rather than a gap list written to fit changes already made.
    expect(Object.keys(TAILORING_SCHEMA.properties)).toEqual([
      "roleIntent",
      "currentPositioning",
      "gaps",
      "positioning",
      "plan",
      "changes",
    ]);
    expect(TAILORING_SCHEMA.required).toEqual([
      "roleIntent",
      "currentPositioning",
      "gaps",
      "positioning",
      "plan",
      "changes",
    ]);
    // Prompt 1's shape: ranked, with why it matters -- not a bare keyword list.
    const gapProperties = TAILORING_SCHEMA.properties.gaps.items.properties;
    expect(Object.keys(gapProperties)).toEqual(["requirement", "priority", "whyItMatters"]);
    expect(gapProperties.priority.enum).toEqual(["high", "medium", "low"]);
    // Every change must say which gap it closes, so the analysis cannot stay
    // in the model's head.
    expect(TAILORING_SCHEMA.properties.changes.items.required).toContain("addressesGap");
    // STILL NO SCORE OF ANY KIND, re-run against the much larger shape. The
    // gap step is the half of Nicole's prompt we took; the estimated match
    // score is the half we deliberately did not.
    const schema = JSON.stringify(TAILORING_SCHEMA);
    expect(schema).not.toMatch(/score|percent|improve[md]/i);
  });

  it("mandates the sequence in the preamble, and says the third step is the one that matters", () => {
    expect(TAILORING_PREAMBLE).toContain("WORK IN THIS ORDER, AND DO NOT SKIP THE THIRD STEP");
    expect(TAILORING_PREAMBLE).toContain("FIND WHAT IS MISSING BEFORE YOU WRITE ANYTHING");
    // The gaps worth most: the ones the resume evidences and never names in
    // the posting's words. This is the sentence the whole ticket turns on.
    expect(TAILORING_PREAMBLE).toContain(
      "THE GAPS WORTH MOST ARE THE ONES THE RESUME ALREADY EVIDENCES SOMEWHERE AND NEVER NAMES IN",
    );
    // And the honest no: a gap the resume cannot speak to is LISTED, not
    // written for. This is what keeps "ask the human" apart from "assert it".
    expect(TAILORING_PREAMBLE).toContain("you write no change for it");
    // THE TRUTHFULNESS RULE'S VERB, PROHIBITION LIST AND CITE-YOUR-SOURCE
    // RULE all survive the gap step word for word -- that claim is about THE
    // GAP STEP, which touched none of them. (726b31c later scoped the verb to
    // replacements and let an insertion reach. That is the one change to this
    // section in five tickets and it was Nicole's; the three strings asserted
    // here are still byte-identical, while the clause EXAMPLES around them
    // were re-pointed at replacements. The dedicated test above pins which is
    // which.)
    expect(TAILORING_PREAMBLE).toContain("Only ever RE-WORD what");
    expect(TAILORING_PREAMBLE).toContain("the resume already SAYS");
    expect(TAILORING_PREAMBLE).toContain("`reason` names that paragraph");
    // AND THE HONEST NO STILL MEANS SOMETHING AFTER 726b31c. "Genuinely
    // cannot speak to" now has a stated meaning, so the gap list cannot be
    // read as "the resume does not use this word" -- which, once an insertion
    // may reach, would have made the no-change rule swallow the permission.
    expect(TAILORING_PREAMBLE).toContain(
      "GENUINELY CANNOT SPEAK TO MEANS THIS RESUME GIVES YOU NO REASON TO RAISE IT",
    );
  });

  it("carries across the instructions from the tool Nicole built herself", () => {
    // Epic 491aaa0: four things her prompts did that ours did not. The gap
    // step is the first; these are the rest that are in this ticket's scope.
    expect(TAILORING_PREAMBLE).toContain("MAKE THE SMALLEST CHANGES NECESSARY");
    expect(TAILORING_PREAMBLE).toContain("Prefer modifying existing lines over replacing whole");
    expect(TAILORING_PREAMBLE).toContain("do not rewrite sections that already match well");
    expect(TAILORING_PREAMBLE).toContain(
      "LET'S ALSO PLEASE TRY AND NOT MAKE THIS LOOK AI GENERATED",
    );
    expect(TAILORING_PREAMBLE).toContain(
      "PRESERVE THE STRUCTURE, THE SECTION ORDER AND THE FORMATTING STYLE",
    );
    // Formatting preserved by INSTRUCTION as well as by the .docx engine:
    // a bullet in a Word document is drawn by Word, so typing one gives two.
    expect(TAILORING_PREAMBLE).toContain("unless that line already has one");
    // 977af13's preamble work on what the tool cannot do, ADAPTED: its
    // delete/move wording was about leaving a line out of a whole-resume
    // rewrite, which this architecture has no way to express at all.
    expect(TAILORING_PREAMBLE).toContain("THIS TOOL CANNOT DELETE A LINE AND CANNOT MOVE ONE");
    expect(TAILORING_PREAMBLE).toContain("offers the user the same content twice");
  });

  it("carries the gap list through the parser and into the outcome", async () => {
    const gaps = [
      {
        requirement: "idempotent payment APIs",
        priority: "high",
        whyItMatters: "The posting names it in its first responsibility.",
      },
      { requirement: "settlement reconciliation", priority: "medium", whyItMatters: "  " },
    ];
    const { client } = fakeClient(
      textReply({ positioning: "Payments owner", gaps, changes: [billingChange()] }),
    );
    const outcome = await createClaudeTailoringSuggester(client).suggest(input());
    expect(outcome.status).toBe("suggested");
    if (outcome.status !== "suggested") return;
    expect(outcome.gaps).toEqual([
      {
        requirement: "idempotent payment APIs",
        priority: "high",
        whyItMatters: "The posting names it in its first responsibility.",
      },
      { requirement: "settlement reconciliation", priority: "medium", whyItMatters: "" },
    ]);
    // It changed nothing about anchoring, exactly as the positioning did not.
    expect(outcome.suggestions).toHaveLength(1);
    expect(outcome.suggestions[0].suggestionId).toBe("word/document.xml#4");
  });

  it("never throws away a usable suggestion set over an unusable gap list", () => {
    // Same trade as `positioning`: an analysis block is worth less than the
    // most expensive call in the app. A missing or broken one degrades to an
    // empty list, never to invalid_shape.
    for (const gaps of [undefined, null, "none", 7, {}, [1, "x", null]]) {
      const reply = parseTailoringResponse(textReply({ gaps, changes: [billingChange()] }));
      expect(reply.gaps).toEqual([]);
      expect(reply.changes).toHaveLength(1);
    }
    // Entry by entry: a usable one survives beside a broken one rather than
    // the broken one taking the list with it.
    expect(
      parseTailoringGaps([
        { requirement: "  PCI scope  ", priority: "low", whyItMatters: "A plus, not a must." },
        { requirement: "", priority: "high", whyItMatters: "no requirement named" },
        { requirement: "on-call ownership", priority: "urgent", whyItMatters: "bad priority" },
        { requirement: "mentoring", priority: "high" },
      ]),
    ).toEqual([
      { requirement: "PCI scope", priority: "low", whyItMatters: "A plus, not a must." },
      { requirement: "mentoring", priority: "high", whyItMatters: "" },
    ]);
  });

  it("shows the gap on the suggestion's own reason, which is the string the user reads", () => {
    const { suggestions } = resolveTailoringSuggestions(
      [
        billingChange({
          reason: "Leads with the payments work.",
          addressesGap: "  idempotent payment APIs  ",
        }),
        {
          part: "word/document.xml",
          paragraphIndex: 6,
          originalText: "Mentored engineers and ran the on-call rotation.",
          operation: "insert_after",
          insertedText: "Reconciled monthly ledger exports against the finance team's figures.",
          reason: "Re-words the reconciliation work in paragraph 4.",
          addressesGap: "settlement reconciliation",
        },
      ],
      input(),
      ANALYSIS,
    );
    expect(suggestions.map((suggestion) => suggestion.reason)).toEqual([
      "Leads with the payments work. Closes the gap: idempotent payment APIs",
      "Re-words the reconciliation work in paragraph 4. Closes the gap: settlement reconciliation",
    ]);
    // AN INSERTION STILL NAMES ITS SOURCE PARAGRAPH (63dc09e's review): the
    // gap is appended AFTER that, so the user reads where the content came
    // from and what it is for, in one sentence.
    expect(suggestions[1].reason).toContain("paragraph 4");
  });

  it("leaves the reason exactly as the model wrote it when there is no gap to add", () => {
    // THE PIN THAT KEEPS EVERY PRE-EXISTING SUGGESTION BYTE-IDENTICAL. A
    // reply that named no gap -- which is every reply in every other test in
    // this file, and every reply from before this ticket -- must come out
    // with its reason untouched, not with an empty label stuck on it.
    const [plain] = resolveTailoringSuggestions([billingChange()], input()).suggestions;
    expect(plain.reason).toBe(billingChange().reason);
    expect(composeTailoringReason("Names payments.", undefined, ANALYSIS)).toBe("Names payments.");
    expect(composeTailoringReason("Names payments.", "   ", ANALYSIS)).toBe("Names payments.");
    // Nor said twice. The prompt asks for the gap in its own field AND tends
    // to name it in the sentence, so the verbatim repeat is the common case.
    expect(
      composeTailoringReason("Names idempotency, which this posting asks for.", "idempotency", {
        gaps: [gap("idempotency")],
        positioning: null,
      }),
    ).toBe("Names idempotency, which this posting asks for.");
    expect(
      composeTailoringReason("Names IDEMPOTENCY first.", "idempotency", {
        gaps: [gap("idempotency")],
        positioning: null,
      }),
    ).toBe("Names IDEMPOTENCY first.");
    // A reason that does not end in punctuation gets a full stop rather than
    // running into the label; an empty one gets the label alone.
    expect(
      composeTailoringReason("Leads with payments", "settlement reconciliation", ANALYSIS),
    ).toBe("Leads with payments. Closes the gap: settlement reconciliation");
    expect(composeTailoringReason("", "settlement reconciliation", ANALYSIS)).toBe(
      "Closes the gap: settlement reconciliation",
    );
    // And a paraphrase is said twice rather than guessed at: there is no
    // fuzzy matching in this module and this is not where the first one goes.
    expect(
      composeTailoringReason("Names idempotent APIs.", "idempotency", {
        gaps: [gap("idempotency")],
        positioning: null,
      }),
    ).toBe("Names idempotent APIs. Closes the gap: idempotency");
  });

  it("never labels a change with a gap this reply did not list", () => {
    // THE DEFECT THIS CLOSES, reproduced by the fable review of this ticket:
    // `addressesGap`'s own schema description tells the model to write the
    // POSITIONING there when a change serves the position rather than a
    // named gap -- and the resolver then prefixed "Closes the gap: " to it
    // regardless, so a card read, in full:
    //
    //     Leads with payments. Closes the gap: Payments owner
    //
    // A positioning is not a gap. Nicole reads that and is told something
    // false about what the change does, on a feature whose whole safety
    // model is that she adjudicates each change.
    expect(composeTailoringReason("Leads with payments.", "Payments owner", ANALYSIS)).toBe(
      "Leads with payments. Serves the positioning: Payments owner",
    );
    // A gap the reply never listed is not claimed at all -- the review
    // probed exactly this: `addressesGap: "kubernetes"` against `gaps: []`.
    expect(composeTailoringReason("Leads with payments.", "kubernetes", ANALYSIS)).toBe(
      "Leads with payments.",
    );
    expect(
      composeTailoringReason("Leads with payments.", "idempotent payment APIs", {
        gaps: [],
        positioning: null,
      }),
    ).toBe("Leads with payments.");
    // EQUALITY, TRIMMED AND CASE-FOLDED -- NOT CONTAINMENT, NOT SIMILARITY.
    // "settlement" is a prefix of a listed requirement and still earns no
    // label: a near-match is exactly the kind of small convenience that
    // would smuggle the first fuzzy comparison into this module.
    expect(composeTailoringReason("Leads with payments.", "settlement", ANALYSIS)).toBe(
      "Leads with payments.",
    );
    expect(
      composeTailoringReason("Leads with payments.", "  IDEMPOTENT Payment APIs ", ANALYSIS),
    ).toBe("Leads with payments. Closes the gap: IDEMPOTENT Payment APIs");
    // A caller with no analysis to offer labels NOTHING, which is the safe
    // direction: a card cannot claim a gap nobody can check.
    expect(composeTailoringReason("Leads with payments.", "idempotent payment APIs")).toBe(
      "Leads with payments.",
    );
    // And the suggestion itself is never refused over a label it could not
    // earn: the model's own reason is what says what the change does.
    const { suggestions, refusals } = resolveTailoringSuggestions(
      [billingChange({ reason: "Leads with payments.", addressesGap: "kubernetes" })],
      input(),
      ANALYSIS,
    );
    expect(refusals).toEqual([]);
    expect(suggestions[0].reason).toBe("Leads with payments.");
  });

  it("the gap it closes reaches the user through the production suggester", async () => {
    // THE WIRING, pinned end to end. Everything else in this block tests
    // resolveTailoringSuggestions directly with an analysis handed to it --
    // which proves nothing about whether suggest() hands it one. A mutant
    // that dropped the third argument at the one real call site killed no
    // test at all until this existed, and the feature would then have
    // shipped labelling nothing while every unit test stayed green.
    const { client } = fakeClient(
      textReply({
        roleIntent: "Own the payment and billing services.",
        currentPositioning: "Reads as a general backend engineer.",
        gaps: [
          {
            requirement: "idempotent payment APIs",
            priority: "high",
            whyItMatters: "The posting names it in its first responsibility.",
          },
        ],
        positioning: "Payments owner",
        plan: ["Name the retry rewrite as idempotency work."],
        changes: [
          billingChange({
            reason: "Leads with the payments work.",
            addressesGap: "idempotent payment APIs",
          }),
        ],
      }),
    );
    const outcome = await createClaudeTailoringSuggester(client).suggest(input());
    expect(outcome.status).toBe("suggested");
    if (outcome.status !== "suggested") return;
    expect(outcome.gaps).toHaveLength(1);
    expect(outcome.suggestions[0].reason).toBe(
      "Leads with the payments work. Closes the gap: idempotent payment APIs",
    );
  });

  it("keeps the gap label on a suggestion that had to be RELOCATED", () => {
    // Nicole's rule is that a change which cannot go exactly where it was
    // asked goes nearby and is FLAGGED, never dropped -- and a flagged card
    // is the one she scrutinises hardest, so it is the last place a label
    // should quietly vanish. Pinned because a mutant that composes the
    // reason only for `as_requested` placements killed no test: the single
    // relocated test above carries no `addressesGap`.
    const { suggestions } = resolveTailoringSuggestions(
      [
        billingChange({
          paragraphIndex: 7,
          reason: "Leads with the payments work.",
          addressesGap: "idempotent payment APIs",
        }),
      ],
      input(),
      ANALYSIS,
    );
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].placement).toBe("relocated");
    expect(suggestions[0].reason).toBe(
      "Leads with the payments work. Closes the gap: idempotent payment APIs",
    );
  });

  it("drops an empty addressesGap at the parser, rather than carrying an empty key", () => {
    // Documented behaviour, now asserted where it happens: a change that
    // named no gap must leave the parser WITHOUT the key, so that no code
    // downstream has to tell "no gap" from "an empty gap", and so a reply
    // from before this ticket parses to the identical object.
    for (const addressesGap of [undefined, "", "   ", 7, null]) {
      const [change] = parseTailoringResponse(
        textReply({ changes: [{ ...billingChange(), addressesGap }] }),
      ).changes;
      expect(Object.keys(change).sort()).toEqual([
        "operation",
        "originalText",
        "paragraphIndex",
        "part",
        "reason",
        "replacementText",
      ]);
    }
    const [named] = parseTailoringResponse(
      textReply({ changes: [{ ...billingChange(), addressesGap: "  mentoring  " }] }),
    ).changes;
    expect(named.addressesGap).toBe("mentoring");
  });

  it("raises the approval cap to 20, in the prompt and in the code together", async () => {
    // Her own tool produced about 15 suggestions per resume. The old cap of
    // 12 sat below that, and the cut is in DOCUMENT ORDER -- the loop refuses
    // everything after the Nth anchorable change -- so what fell off the end
    // was the skills line and the keyword work at the bottom of the resume.
    expect(MAX_TAILORING_SUGGESTIONS).toBe(20);
    const { client, calls } = fakeClient(textReply({ changes: [] }));
    await createClaudeTailoringSuggester(client).suggest(input());
    const suffix = (calls[0].messages[0].content as { text: string }[])[1].text;
    expect(suffix).toContain("Return at most 20 changes");
  });

  it("raises the length ceiling to 40%, which is what lets a reworded line name anything new", async () => {
    // THE ARGUMENT WAS STRUCTURAL, not a fixture count, AS LONG AS NEVER DROP
    // HELD: under that now-lifted rule (ticket bcef653) a replacement had to
    // keep every fact of the original, and +5% of a 100-char bullet is one
    // short word, so the only replacement that could ever fit was one that
    // said the same things in the same space -- a reordering, which kept its
    // length by construction. The old ceiling was a reordering filter.
    // NOW THAT A LINE MAY SAY LESS, the argument is a trade-off rather than a
    // guarantee, and it is MONOTONIC -- more headroom always makes a drop
    // less forced -- so it can only argue AGAINST a tight ceiling, never
    // select 40 specifically. The upper bound is the layout-risk half of
    // DEFAULT_TAILORING_LENGTH_PERCENT's comment: together the two bracket
    // the figure rather than deriving it.
    // THE DISTINCTION THIS PROTECTS -- "dropped because this reader doesn't
    // need it" vs. "dropped to fit" -- IS OBSERVABLE NOWHERE: nothing records
    // that material was dropped, `too_long` fires on length alone, and the
    // approval card shows the drop, never the reason for it. That is
    // Nicole's rejected-machinery decision (no reversal, no structured record
    // of what was dropped), not an oversight -- said plainly, per this
    // file's own "DO NOT OVERSTATE IT" precedent.
    // (The block below measures one hand-authored reply, written while NEVER
    // DROP still held; it illustrates the OLD argument and must not be
    // quoted as "about half" -- two of its refusals are over budget by a
    // single character.)
    expect(DEFAULT_TAILORING_LENGTH_PERCENT).toBe(40);
    expect(maxReplacementChars(100, { mode: "within_percent", percent: 40 })).toBe(140);
    // The route runs bounded, at this figure -- the prompt the model reads
    // and the check the code runs are the same number.
    const { client, calls } = fakeClient(textReply({ changes: [] }));
    await createClaudeTailoringSuggester(client).suggest(
      input({ lengthConstraint: { mode: "within_percent", percent: 40 } }),
    );
    const suffix = (calls[0].messages[0].content as { text: string }[])[1].text;
    const original = PARAGRAPHS[1].text.length;
    // Derived from the real function, not a hand-copied `floor(len * 1.4)`
    // -- ticket 76375b3's review caught that this assertion, read literally,
    // pinned TAILORING_LENGTH_FLOOR_CHARS <= 30 by COINCIDENCE: PARAGRAPHS[1]
    // is exactly 75 characters, the break-even point where
    // `floor(75 * 1.4) === 75 + 30 === 105`, so the bare percentage formula
    // and the floored one agreed by accident, not by this test actually
    // exercising the floor. docx-insertion.test.ts had the same pattern and
    // was fixed the same way (that one did NOT survive by coincidence; it
    // went silently wrong until deriving it from the real function).
    expect(suffix).toContain(
      `"maxReplacementChars":${maxReplacementChars(original, { mode: "within_percent", percent: 40 })}`,
    );
  });
});

// --------------------------------------------------------------------------
// COUNT AND MIX ON A SYNTHETIC FIXTURE (ticket 67fb8ba's acceptance criterion).
//
// WHAT THIS MEASURES, EXACTLY, because the figure is easy to misread: it is
// ONE hand-authored reply -- 14 changes written by the implementer of this
// ticket, not by any model -- pushed through resolveTailoringSuggestions
// under the OLD +5% ceiling and under the NEW +40% one. The numbers are a
// property of THIS FIXTURE and of the resolver's arithmetic. They say which
// kinds of change each ceiling admits. They say NOTHING about what a live
// model would write, and nothing whatsoever about quality or match score.
//
// The count itself is authored -- 14 changes come back because 14 were
// written -- so the count is NOT evidence about volume. What is evidence is
// the SHAPE of what survives: at +5% the surviving set is four fifths pure
// reordering, which is ticket 977af13's measurement reproduced here, and the
// output Nicole described as "kind of nothing".
//
// The resume and the posting are INVENTED for this test. Her real resumes
// and a friend's live in docx-samples/, which is gitignored, and nothing
// from them is committed or printed here.
// --------------------------------------------------------------------------
describe("count and mix, measured on a synthetic reply", () => {
  /** Invented. Indices are non-contiguous, as a real document's are. */
  const RESUME: ResumeParagraph[] = [
    { part: "word/document.xml", paragraphIndex: 0, text: "Rowan Vesper" },
    { part: "word/document.xml", paragraphIndex: 1, text: "rowan.vesper@example.com" },
    { part: "word/document.xml", paragraphIndex: 3, text: "SUMMARY" },
    {
      part: "word/document.xml",
      paragraphIndex: 4,
      text: "Software engineer with eight years building and running backend services for small teams.",
    },
    { part: "word/document.xml", paragraphIndex: 6, text: "EXPERIENCE" },
    {
      part: "word/document.xml",
      paragraphIndex: 7,
      text: "Senior Software Engineer, Harbourline Logistics - 2021-2026",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 8,
      text: "Built and ran the invoicing service that every customer statement goes through, including a rewrite of its retry handling.",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 9,
      text: "Worked with the finance team to reconcile ledger exports each month and fixed the mismatches they found.",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 10,
      text: "Mentored three engineers and ran the on-call rotation for the team's services.",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 11,
      text: "Moved the nightly batch jobs onto a queue so a failed job could be retried on its own.",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 12,
      text: "Kept the service's runbooks current and ran the quarterly failover drills.",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 13,
      text: "Took part in the weekly reliability review for the team's services.",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 15,
      text: "Software Engineer, Greymoor Tools - 2018-2021",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 16,
      text: "Maintained a Django monolith serving the company's internal reporting.",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 17,
      text: "Moved the slowest reports onto a queue and cut their run time.",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 18,
      text: "Reviewed other engineers' changes and wrote the team's testing guide.",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 19,
      text: "Wrote the ingestion jobs that pulled order data in each night.",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 21,
      text: "Junior Developer, Tamarind Labs - 2016-2018",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 22,
      text: "Fixed bugs in the customer portal and wrote its first integration tests.",
    },
    {
      part: "word/document.xml",
      paragraphIndex: 23,
      text: "Helped migrate the reporting database to Postgres.",
    },
    { part: "word/document.xml", paragraphIndex: 25, text: "SKILLS" },
    {
      part: "word/document.xml",
      paragraphIndex: 26,
      text: "Python, PostgreSQL, Django, Celery, Docker, AWS.",
    },
  ];

  function reword(
    paragraphIndex: number,
    replacementText: string,
    addressesGap?: string,
  ): RawTailoringChange {
    const original = RESUME.find(
      (paragraph) => paragraph.paragraphIndex === paragraphIndex,
    ) as ResumeParagraph;
    return {
      operation: "replace",
      part: original.part,
      paragraphIndex,
      originalText: original.text,
      replacementText,
      reason: "Fixture change.",
      ...(addressesGap === undefined ? {} : { addressesGap }),
    };
  }

  function addAfter(
    paragraphIndex: number,
    insertedText: string,
    addressesGap: string,
  ): RawTailoringChange {
    const anchor = RESUME.find(
      (paragraph) => paragraph.paragraphIndex === paragraphIndex,
    ) as ResumeParagraph;
    return {
      operation: "insert_after",
      part: anchor.part,
      paragraphIndex,
      originalText: anchor.text,
      insertedText,
      reason: "Fixture addition; re-words paragraph 9.",
      addressesGap,
    };
  }

  /**
   * FOUR PURE REORDERINGS. Every word of the original is still there, in a
   * different order -- so they keep their length by construction and clear
   * ANY ceiling. This is the class the +5% budget was selecting for.
   */
  const REORDERINGS = [
    reword(
      9,
      "Reconciled ledger exports each month with the finance team and fixed the mismatches they found.",
    ),
    reword(10, "Ran the on-call rotation for the team's services and mentored three engineers."),
    reword(17, "Cut report run time by moving the slowest reports onto a queue."),
    reword(23, "Migrated the reporting database to Postgres."),
  ];

  /**
   * SEVEN GAP-CLOSING REWORDINGS, each naming something this posting asks
   * for in the posting's own vocabulary. Naming a requirement costs
   * characters -- that is the entire reason this class is length-sensitive
   * and the reordering class is not.
   */
  const GAP_CLOSING = [
    reword(
      4,
      "Payments-focused backend engineer with eight years owning billing and reconciliation services.",
      "payments domain ownership",
    ),
    reword(
      8,
      "Owned the invoicing and billing service behind every customer statement, including an idempotent rewrite of its retry handling.",
      "idempotent payment APIs",
    ),
    reword(
      12,
      "Owned the runbooks for the billing path and ran the quarterly failover drills.",
      "operational ownership",
    ),
    reword(
      16,
      "Maintained the Django monolith behind the company's internal financial reporting.",
      "financial systems experience",
    ),
    reword(
      22,
      "Fixed payment-portal bugs and wrote its first integration tests against the processor sandbox.",
      "processor integration",
    ),
    // Over even the new ceiling: the cap is still a cap.
    reword(
      18,
      "Reviewed other engineers' changes and wrote the team's testing guide, which the whole group still follows today.",
      "mentoring",
    ),
    reword(
      26,
      "Python, PostgreSQL (settlement reconciliation), Django, Celery, Docker, AWS.",
      "settlement reconciliation",
    ),
  ];

  /** THREE ADDITIONS, anchored on bullets nothing else touches. */
  const ADDITIONS = [
    addAfter(
      11,
      "Rebuilt the retry path so a failed charge is retried on its own rather than lost.",
      "dead-letter handling",
    ),
    addAfter(
      13,
      "Produced the monthly reconciliation that the finance team signed off on.",
      "settlement reconciliation",
    ),
    addAfter(
      19,
      "Made the nightly ingestion jobs idempotent so a re-run cannot double-count an order.",
      "idempotent payment APIs",
    ),
  ];

  const REPLY = [...REORDERINGS, ...GAP_CLOSING, ...ADDITIONS];

  /**
   * The gap list this reply would have carried: every `addressesGap` above,
   * listed. Passed to the resolver because a label is only written when it
   * matches a gap the same reply listed -- see composeTailoringReason. The
   * four reorderings name no gap, which is why eight of the twelve surviving
   * cards carry a label and four do not.
   */
  const ANALYSIS: TailoringAnalysis = {
    gaps: [
      "payments domain ownership",
      "idempotent payment APIs",
      "operational ownership",
      "financial systems experience",
      "processor integration",
      "mentoring",
      "settlement reconciliation",
      "dead-letter handling",
    ].map((requirement) => ({
      requirement,
      priority: "high" as const,
      whyItMatters: "Named in the posting.",
    })),
    positioning: "Payments platform engineer",
  };

  function measure(percent: number) {
    const { suggestions, refusals } = resolveTailoringSuggestions(
      REPLY,
      input({ paragraphs: RESUME, lengthConstraint: { mode: "within_percent", percent } }),
      ANALYSIS,
    );
    const added = suggestions.filter(
      (suggestion) => suggestion.operation === "insert_after",
    ).length;
    const reorderings = suggestions.filter((suggestion) =>
      REORDERINGS.some(
        (change) => change.paragraphIndex === suggestion.actualAnchor.paragraphIndex,
      ),
    ).length;
    return {
      kept: suggestions.length,
      reworded: suggestions.length - added,
      added,
      reorderings,
      tooLong: refusals.filter((refusal) => refusal.reason === "too_long").length,
    };
  }

  it("admits the gap-closing changes at 40% that the old 5% ceiling threw away, and now the floor rescues the SKILLS line too", () => {
    expect(REPLY).toHaveLength(14);

    const tight = measure(5);
    const loose = measure(DEFAULT_TAILORING_LENGTH_PERCENT);

    // HISTORICALLY (67fb8ba, pre-floor): 6 of 14 survived at +5%, and FOUR
    // OF THE FIVE surviving rewordings were pure reorderings -- the +5%
    // budget was not a length filter, it was a reordering filter. Exactly
    // 977af13's finding. See DEFAULT_TAILORING_LENGTH_PERCENT's comment for
    // that historical figure.
    //
    // LIVE, TODAY (ticket 76375b3): TAILORING_LENGTH_FLOOR_CHARS now sets
    // the ceiling for every anchor in this fixture, even at +5%, because
    // none of them is long enough for 5% of its length to exceed the floor
    // (that needs roughly 600 characters). So re-running the SAME reply at
    // +5% through today's code no longer reproduces the historical result
    // -- it keeps 13 of 14, identical to +40% on this fixture. That is the
    // floor correctly doing its job at the short end, not a sign the two
    // percentages stopped differing in general -- see that constant's
    // comment for a long-enough-paragraph counterexample.
    expect(tight).toEqual({ kept: 13, reworded: 10, added: 3, reorderings: 4, tooLong: 1 });

    // THE SKILLS LINE (paragraph 26, 48 chars -> 76, a 2-word parenthetical)
    // is the ninth gap-closing survivor and the ticket 76375b3 acceptance
    // case: even +40% alone refused it (budget was floor(48*1.4)=67 < 76),
    // and the floor (48+30=78 >= 76) now admits it. 13 of 14 survive -- all
    // four reorderings, six of the seven gap-closing rewordings, and all
    // three additions. The mix is 10 reworded / 3 added, against 9 / 3
    // before this ticket.
    expect(loose).toEqual({ kept: 13, reworded: 10, added: 3, reorderings: 4, tooLong: 1 });

    // AND IT IS STILL A CAP, which is the reason the ceiling was raised
    // (and now floored) rather than removed: one change that runs more than
    // half again as long as the line it replaces is still refused.
    expect(loose.tooLong).toBe(1);
    // Every kept change is still inside its own paragraph's budget -- the
    // code check, not the prompt's request.
    const { suggestions } = resolveTailoringSuggestions(
      REPLY,
      input({
        paragraphs: RESUME,
        lengthConstraint: { mode: "within_percent", percent: DEFAULT_TAILORING_LENGTH_PERCENT },
      }),
      ANALYSIS,
    );
    for (const suggestion of suggestions) {
      const text =
        suggestion.operation === "insert_after"
          ? suggestion.insertedText
          : suggestion.replacementText;
      expect(text.length).toBeLessThanOrEqual(
        maxReplacementChars(suggestion.actualAnchor.expectedText.length, {
          mode: "within_percent",
          percent: DEFAULT_TAILORING_LENGTH_PERCENT,
        }) ?? 0,
      );
    }
  });

  it("puts the gap each change closes in front of the user, on all 13", () => {
    const { suggestions } = resolveTailoringSuggestions(
      REPLY,
      input({
        paragraphs: RESUME,
        lengthConstraint: { mode: "within_percent", percent: DEFAULT_TAILORING_LENGTH_PERCENT },
      }),
      ANALYSIS,
    );
    // The four reorderings in this fixture deliberately name no gap -- a
    // change that closes nothing is what the prompt now argues against, and
    // its reason must still come through untouched.
    const withGap = suggestions.filter((suggestion) =>
      suggestion.reason.includes("Closes the gap: "),
    );
    // One more than before this ticket: the SKILLS line (paragraph 26,
    // "settlement reconciliation") now survives too, and it names a gap.
    expect(withGap).toHaveLength(9);
    expect(suggestions).toHaveLength(13);
    expect(
      suggestions
        .filter((suggestion) => !suggestion.reason.includes("Closes the gap: "))
        .every((suggestion) => suggestion.reason === "Fixture change."),
    ).toBe(true);
    // Each surviving addition names BOTH its source paragraph (63dc09e) and
    // the gap it closes (this ticket), in the one string the card renders.
    for (const suggestion of suggestions.filter(
      (candidate) => candidate.operation === "insert_after",
    )) {
      expect(suggestion.reason).toContain("re-words paragraph 9");
      expect(suggestion.reason).toContain("Closes the gap: ");
    }
  });
});
