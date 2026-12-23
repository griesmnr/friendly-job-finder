import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { applyApprovedTailoring } from "../src/resumes/docx-edit.js";
import { DOCUMENT_XML_PART, extractDocxParagraphs } from "../src/resumes/docx-text.js";
import { buildTestDocxWithBody } from "./helpers/docx-fixture.js";

// --------------------------------------------------------------------------
// INTRA-SENTENCE FORMATTING THROUGH A SUBSTITUTION (ticket 3047791).
//
// A rewritten paragraph used to come back flattened to one formatting: the
// new wording went into the first overlapped run and every other overlapped
// `<w:t>` was emptied, so a bold phrase, an italic label or a hyperlink
// inside the rewritten span was destroyed. Ticket 6732623 measured that on a
// real resume (3 of 4 substituted bullets), and ticket 3047791 measured the
// population: 26 of 99 bullet paragraphs across the three real documents
// span more than one formatting, 23 of them on one document, split 11
// interior / 6 lead-in / 6 trailing.
//
// Two mechanisms carry formatting through, and these tests pin both:
//   1. affix trimming, which keeps an unchanged lead-in or tail OUTSIDE the
//      rewritten span altogether;
//   2. verbatim span preservation, which splits the replacement across the
//      paragraph's existing runs when the differently formatted fragments
//      still appear in it verbatim and in order.
//
// Every fixture here is invented string literals built into an in-memory
// .docx (test/helpers/docx-fixture.ts), per this suite's fixture-realism
// rule. Nothing is read from docx-samples/, which holds real people's
// resumes and is gitignored. The SHAPES below are taken from the
// measurement; the words are not.
// --------------------------------------------------------------------------

const BULLET_PPR = "<w:pPr><w:numPr><w:ilvl w:val=\"0\"/><w:numId w:val='3'/></w:numPr></w:pPr>";

const BOLD_RUN = "<w:rPr><w:b/><w:bCs/></w:rPr>";
const ITALIC_RUN = "<w:rPr><w:b/><w:bCs/><w:i/><w:iCs/></w:rPr>";
const LINK_RUN = '<w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr>';

function run(text: string, rPr = ""): string {
  return `<w:r>${rPr}<w:t xml:space="preserve">${text}</w:t></w:r>`;
}

function link(id: string, text: string, rPr = LINK_RUN): string {
  return `<w:hyperlink r:id="${id}">${run(text, rPr)}</w:hyperlink>`;
}

function bullet(...runs: string[]): string {
  return `<w:p>${BULLET_PPR}${runs.join("")}</w:p>`;
}

/** Apply one replacement to paragraph 0 of a one-paragraph document. */
function rewrite(body: string, original: string, replacementText: string) {
  const docx = buildTestDocxWithBody(body);
  const handles = extractDocxParagraphs(docx).paragraphs;
  if (handles === null) throw new Error("fixture produced no handles");
  // The fixture's own text, asserted rather than assumed: a typo in the run
  // literals above would otherwise show up as a text_mismatch refusal three
  // assertions later, which says nothing about what went wrong.
  expect(handles.map((handle) => handle.text)).toEqual([original]);

  const written = applyApprovedTailoring(docx, [
    {
      actualAnchor: { part: DOCUMENT_XML_PART, paragraphIndex: 0, expectedText: original },
      replacementText,
    },
  ]);
  const xml = written.bytes === null ? "" : strFromU8(unzipSync(written.bytes)[DOCUMENT_XML_PART]);
  const after = written.bytes === null ? null : extractDocxParagraphs(written.bytes).paragraphs;
  return { written, xml, text: after?.[0]?.text ?? null, paragraphs: after?.length ?? 0 };
}

describe("intra-sentence formatting through a substitution", () => {
  // THE SHAPE THIS TICKET EXISTS FOR, and all three cases in one paragraph:
  // a bold lead-in, a bold fragment in the interior of the rewritten span,
  // and a hyperlink. Before ticket 3047791 this paragraph came back with the
  // interior bold gone, the link's text deleted and an empty <w:hyperlink>
  // left behind, and every word of the replacement in one flat formatting.
  const LEAD_IN_AND_LINK = bullet(
    run("Platform lead:", BOLD_RUN),
    run(" rebuilt "),
    run("Atlas Deploy", BOLD_RUN),
    run(", the release tool at "),
    link("rId7", "example.com/atlas"),
    run(", for 40 engineers."),
  );
  const LEAD_IN_AND_LINK_TEXT =
    "Platform lead: rebuilt Atlas Deploy, the release tool at example.com/atlas, for 40 engineers.";

  it("keeps a bold lead-in, an interior bold span and a hyperlink through a rewrite", () => {
    const result = rewrite(
      LEAD_IN_AND_LINK,
      LEAD_IN_AND_LINK_TEXT,
      "Platform lead: owned Atlas Deploy, the release and rollback tool at " +
        "example.com/atlas, now serving 120 engineers.",
    );

    expect(result.written.refused).toEqual([]);
    expect(result.text).toBe(
      "Platform lead: owned Atlas Deploy, the release and rollback tool at " +
        "example.com/atlas, now serving 120 engineers.",
    );
    expect(result.paragraphs).toBe(1);

    // The bold lead-in never entered the rewritten span: affix trimming
    // stopped at the word boundary after it. Byte-for-byte as Word wrote it.
    expect(result.xml).toContain(run("Platform lead:", BOLD_RUN));
    // The interior bold fragment and the hyperlink DID sit inside the span,
    // and were carried through verbatim with their own runs. This is the
    // assertion that fails without the preservation path.
    expect(result.xml).toContain(run("Atlas Deploy", BOLD_RUN));
    expect(result.xml).toContain(link("rId7", "example.com/atlas"));

    const applied = result.written.applied[0];
    expect(applied.preservedFormattedSpans).toBe(2);
    expect(applied.formattingLostInsideSpan).toBe(false);
    // Nothing was written into the link, so the new words are not part of it.
    expect(applied.intoHyperlink).toBe(false);
  });

  it("preserves the interior bold span measured as the commonest real shape", () => {
    // 11 of the 23 multi-formatting bullets on the real document have the
    // differently formatted fragment in the INTERIOR, which is exactly the
    // place affix trimming cannot reach from either end.
    const result = rewrite(
      bullet(run("Shipped "), run("Atlas Deploy", BOLD_RUN), run(" to the whole org.")),
      "Shipped Atlas Deploy to the whole org.",
      "Rebuilt and shipped Atlas Deploy to every engineering team.",
    );

    expect(result.text).toBe("Rebuilt and shipped Atlas Deploy to every engineering team.");
    expect(result.xml).toContain(run("Atlas Deploy", BOLD_RUN));
    expect(result.written.applied[0].preservedFormattedSpans).toBe(1);
    expect(result.written.applied[0].formattingLostInsideSpan).toBe(false);
  });

  it("preserves two differently formatted fragments that sit next to each other", () => {
    // The friend's document has this: a bold fragment immediately followed
    // by a small-caps one, with no ordinary text between them. The second
    // must be matched where the first ended rather than searched for, or a
    // repeat of its text earlier in the replacement would split the
    // paragraph in the wrong place.
    const result = rewrite(
      bullet(
        run("Delivered the "),
        run("Atlas", BOLD_RUN),
        run(" Deploy", ITALIC_RUN),
        run(" migration on time."),
      ),
      "Delivered the Atlas Deploy migration on time.",
      "Led the Atlas Deploy migration and the cutover behind it.",
    );

    expect(result.text).toBe("Led the Atlas Deploy migration and the cutover behind it.");
    expect(result.xml).toContain(run("Atlas", BOLD_RUN));
    expect(result.xml).toContain(run(" Deploy", ITALIC_RUN));
    expect(result.written.applied[0].preservedFormattedSpans).toBe(2);
  });

  it("never elects a hyperlink as the editable formatting, even when the links are the bulk of the paragraph", () => {
    // The contact-line shape, and the one case where "rewrite the formatting
    // that holds the most characters" is actively wrong: both links together
    // are longer than the words around them, so a character count alone
    // would write the new wording INSIDE the user's hyperlinks.
    const body = `<w:p>${run("Portfolio ")}${link("rId7", "example.com/atlas-portfolio")}${run(
      " and ",
    )}${link("rId8", "example.com/atlas-writeups")}${run(" here.")}</w:p>`;
    const result = rewrite(
      body,
      "Portfolio example.com/atlas-portfolio and example.com/atlas-writeups here.",
      "Selected work at example.com/atlas-portfolio and example.com/atlas-writeups, " +
        "with write-ups.",
    );

    expect(result.text).toBe(
      "Selected work at example.com/atlas-portfolio and example.com/atlas-writeups, with write-ups.",
    );
    expect(result.xml).toContain(link("rId7", "example.com/atlas-portfolio"));
    expect(result.xml).toContain(link("rId8", "example.com/atlas-writeups"));
    expect(result.written.applied[0].intoHyperlink).toBe(false);
    expect(result.written.applied[0].formattingLostInsideSpan).toBe(false);
  });

  it("pins the hyperlink-preference guard: a lone trailing fragment shorter than the link must still win", () => {
    // The shape the guard actually exists for, and the reason it is not
    // dead code: affix trimming's own word-boundary backoff can land INSIDE
    // a hyperlink's text when that text has no internal whitespace, because
    // backing off a changed suffix stops at the nearest preceding space --
    // which here is before the link, not after it. So the narrowed span
    // starts partway into the link rather than at a word boundary outside
    // it, and both an "editable link" and an "editable trailing fragment"
    // decomposition align: the replacement both starts with the link's
    // text (link-editable, searching for the trailing fragment after it)
    // and ends with the trailing fragment unchanged in place
    // (fragment-editable, matching the link's text verbatim at the front).
    // By character count alone the link outranks the one-character trailing
    // fragment, so without the inHyperlink tie-break coming first in the
    // sort, the link would be elected editable and the new wording would be
    // written INSIDE it.
    const result = rewrite(
      bullet(run("Roadmap (see "), link("rId9", "trackbox.example"), run(")")),
      "Roadmap (see trackbox.example)",
      "Roadmap (see trackbox.example, revised quarterly)",
    );

    expect(result.written.refused).toEqual([]);
    expect(result.text).toBe("Roadmap (see trackbox.example, revised quarterly)");
    expect(result.paragraphs).toBe(1);
    // The link's own run is carried through untouched -- nothing was
    // written into it, so its text cannot have grown.
    expect(result.xml).toContain(link("rId9", "trackbox.example"));
    expect(result.written.applied[0].intoHyperlink).toBe(false);
    expect(result.written.applied[0].preservedFormattedSpans).toBe(1);
    expect(result.written.applied[0].formattingLostInsideSpan).toBe(false);
  });

  it("writes the replacement EXACTLY, even when an immutable fragment repeats in it", () => {
    // The one thing a mis-chosen match can do is move a formatting boundary.
    // It must never drop, duplicate or reorder a word -- which is why the
    // written chunks are reassembled and compared against the replacement
    // before any splice is accepted.
    const replacement = "Ran CI for CI builds and CI releases across CI.";
    const result = rewrite(
      bullet(run("Owned "), run("CI", BOLD_RUN), run(" for the platform.")),
      "Owned CI for the platform.",
      replacement,
    );

    expect(result.text).toBe(replacement);
    expect(result.paragraphs).toBe(1);
    // Exactly one bold "CI" exists afterwards: a preserved fragment is
    // carried through, never copied.
    expect(result.xml.match(/<w:b\/>/g)).toHaveLength(1);
  });

  it("an empty <w:t/> carrying its own formatting does not split the text around it", () => {
    // Word really writes these -- an empty run left behind with a formatting
    // mark on it. A zero-width element shows the reader no formatting at
    // all, so it must not invent a boundary: here it sits BETWEEN two
    // stretches of ordinary text, and treating it as its own formatting
    // would leave two editable stretches with nothing matchable between
    // them, which is a shape preservation has to give up on.
    const result = rewrite(
      bullet(
        run("Shipped "),
        run("Atlas Deploy", BOLD_RUN),
        run(" to the "),
        `<w:r>${ITALIC_RUN}<w:t/></w:r>`,
        run("whole org."),
      ),
      "Shipped Atlas Deploy to the whole org.",
      "Rebuilt and shipped Atlas Deploy to every engineering team.",
    );

    expect(result.text).toBe("Rebuilt and shipped Atlas Deploy to every engineering team.");
    expect(result.xml).toContain(run("Atlas Deploy", BOLD_RUN));
    expect(result.written.applied[0].preservedFormattedSpans).toBe(1);
    expect(result.written.applied[0].formattingLostInsideSpan).toBe(false);
  });
});

describe("what preservation cannot do, reported rather than faked", () => {
  it("falls back and REPORTS the loss when the model rewords the bold text itself", () => {
    // THE CASE THAT IS OUT OF REACH IN PRINCIPLE, and the reason this module
    // still has a formattingLostInsideSpan flag: the new wording is not the
    // old wording, so "which characters were bold" has no answer. What must
    // not happen is a silent claim that it does.
    const result = rewrite(
      bullet(run("Shipped "), run("Atlas Deploy", BOLD_RUN), run(" to the whole org.")),
      "Shipped Atlas Deploy to the whole org.",
      "Delivered the Atlas release platform to every team.",
    );

    expect(result.written.refused).toEqual([]);
    expect(result.text).toBe("Delivered the Atlas release platform to every team.");
    expect(result.paragraphs).toBe(1);
    expect(result.written.applied[0].preservedFormattedSpans).toBe(0);
    expect(result.written.applied[0].formattingLostInsideSpan).toBe(true);
  });

  it("lets a rewrite of ONLY the bold fragment inherit the bold, and says nothing was lost", () => {
    // Unchanged behaviour, pinned because it looks like the case above and
    // is not. When affix trimming narrows the span to the differently
    // formatted fragment ALONE, the span crosses one formatting, so the new
    // wording goes into that run and comes back bold. There is no second
    // formatting in the span to lose, and no run outside it to put anything
    // in -- so "nothing was lost" is the truth here, even though the bold now
    // covers words the user never bolded.
    const result = rewrite(
      bullet(run("Shipped "), run("Atlas Deploy", BOLD_RUN), run(" to the whole org.")),
      "Shipped Atlas Deploy to the whole org.",
      "Shipped the Atlas release platform to the whole org.",
    );

    expect(result.text).toBe("Shipped the Atlas release platform to the whole org.");
    expect(result.written.applied[0].distinctRunFormats).toBe(1);
    expect(result.written.applied[0].formattingLostInsideSpan).toBe(false);
    expect(result.written.applied[0].preservedFormattedSpans).toBe(0);
    expect(result.xml).toContain(run("the Atlas release platform", BOLD_RUN));
    // The runs on either side kept their own text and their own formatting.
    expect(result.xml).toContain(run("Shipped "));
    expect(result.xml).toContain(run(" to the whole org."));
  });

  it("falls back when new words land BEFORE an immutable lead-in, because no run exists to hold them", () => {
    // Inserting ahead of the first fragment in the paragraph has nowhere to
    // go: the only run at that position is the bold one, and putting the new
    // words in it would make them bold -- a formatting change nobody
    // approved. Reported as a loss instead of guessed at. Lifting this needs
    // a new <w:r>, which this module deliberately never emits.
    const result = rewrite(
      bullet(run("Tooling:", BOLD_RUN), run(" built a CI pipeline.")),
      "Tooling: built a CI pipeline.",
      "Owned Tooling: built and ran a CI pipeline.",
    );

    expect(result.text).toBe("Owned Tooling: built and ran a CI pipeline.");
    expect(result.written.applied[0].formattingLostInsideSpan).toBe(true);
    expect(result.written.applied[0].preservedFormattedSpans).toBe(0);
  });

  it("falls back rather than pushing trailing words into an immutable fragment", () => {
    // The replacement adds words AFTER the bold fragment that ends the
    // paragraph. There is no run past it to hold them, so placing them would
    // mean growing the bold run and bolding words the user never bolded.
    // Two guards stand here -- the cursor must reach the end of the
    // replacement, and the written chunks are reassembled and compared
    // against it -- and the thing they must never allow is the quiet
    // alternative: dropping the trailing words and shipping a shorter
    // sentence than the one that was approved.
    const result = rewrite(
      bullet(run("Owned the "), run("Atlas Deploy pipeline", BOLD_RUN)),
      "Owned the Atlas Deploy pipeline",
      "Rebuilt the Atlas Deploy pipeline from scratch",
    );

    expect(result.text).toBe("Rebuilt the Atlas Deploy pipeline from scratch");
    expect(result.written.applied[0].preservedFormattedSpans).toBe(0);
    expect(result.written.applied[0].formattingLostInsideSpan).toBe(true);
  });

  it("reports a span that crosses a hyperlink boundary as a loss even when every w:rPr matches", () => {
    // distinctRunFormats compares w:rPr and cannot see this: the link lives
    // on the enclosing <w:hyperlink>, not on the run, so a span crossing into
    // one with identical run properties used to report no loss at all while
    // destroying the link.
    const result = rewrite(
      bullet(run("See "), link("rId7", "example.com/atlas", ""), run(" for the writeup.")),
      "See example.com/atlas for the writeup.",
      "Read the full case study on how we rebuilt it.",
    );

    expect(result.text).toBe("Read the full case study on how we rebuilt it.");
    expect(result.written.applied[0].distinctRunFormats).toBe(1);
    expect(result.written.applied[0].formattingLostInsideSpan).toBe(true);
  });
});
