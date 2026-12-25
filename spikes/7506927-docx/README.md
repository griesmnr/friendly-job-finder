**Research snapshot as of 2026-12-15 (commit `da13d31`).** This document
describes the repository as it was then. Several present-tense claims about
`apps/api` are no longer true — the .docx engine described here as
nonexistent has since been built. See tickets `7506927` (comments #2–#5) and
`5a9f908` for what has changed since.

---

# Spike 7506927 — can we edit a user's .docx in place?

Child of epic 491aaa0. Research only: no engine, no UI, no endpoint, no
migration, no Anthropic call was built here.

**Everything in `fixtures/` is invented.** Names, employers, schools, emails
and phone numbers are made up; emails use the RFC 2606 reserved
`example.com` domain and phone numbers the 555-01xx range reserved for
fiction. No real resume was read, and nothing was read from, derived from or
written to the `jobsearch` database. `out/fixture-text-audit.txt` lists every
visible string in all five fixtures in one place so this is checkable rather
than asserted.

---

## The answer: YES, WITH CONSTRAINTS

In-place substitution into a real OOXML package works, and it works on all
five layout shapes. All five edited files are valid zips, every XML part is
well formed, an independent OOXML reader (mammoth) reads them without a
single warning, the new wording is present, the targeted paragraph reads
exactly what it should, the paragraph count is unchanged, and the **only**
byte that differs anywhere in the package is `word/document.xml`. Styles,
theme, numbering, settings, relationships and fonts come through untouched,
because they are copied through untouched.

The constraints, in the order they matter:

1. **Intra-sentence character formatting inside a replaced span is lost.**
   Not the paragraph's formatting — that survives perfectly — but a bold
   number or an italic product name *inside* the sentence being rewritten.
   This is unavoidable in principle: the new wording is not the old wording,
   so there is no answer to "which characters were bold". Affix trimming
   (below) cuts how often it bites from 8 of 13 edits to 3 of 13.
2. **Fixed-height text boxes clip silently.** A box written without
   `<a:spAutoFit/>` has a hard height. Text that wraps to one more line than
   fits is simply not drawn — no error, no warning, nothing in the file to
   say it happened. This is the one failure mode that is invisible both to
   the engine and to any validity check.
3. **Edits must be addressed by paragraph handle, never by "find this
   text".** Demonstrated below: text-matching silently rewrote a job heading
   nobody had approved.
4. **Some documents must be refused outright**, not edited and hoped for:
   tracked changes and content controls. A preflight classifier is required.

   *Implementation note:* `preflight.mjs` tests `/<w:(ins|del)\b/`, which
   catches those two elements including attributed forms, but checks **none**
   of `w:moveFrom`, `w:moveTo`, `w:rPrChange` or `w:pPrChange`; and
   separately, its content-control test is a bare `/<w:sdt>/` which misses
   any attributed `<w:sdt ...>` and misses `w:sdtContent` entirely. No
   fixture in this spike contains tracked changes at all, so this constraint
   was reasoned, never measured. See ticket `5a9f908` for the real
   implementation.
5. **"Opens in Microsoft Word" was not verified in this container** — there
   is no Word and no LibreOffice here. See *What this spike could not
   determine*.

---

## The central technical problem: run splitting

Word splits one visible sentence across an arbitrary number of `<w:r>` runs.
Confirmed on **genuine Word output**, not on anything this spike wrote
(`out/census-real-word.txt`):

```
underline.docx      "The Sunset Tree"                   -> 3 runs, 3 distinct w:rPr
strikethrough.docx  "Today's Special: Salmon Sold out"   -> 3 runs, middle run is one space
comments.docx       "Ouch."                             -> 2 runs, split between the word and its full stop
footnote-hyperlink  " Example"                          -> 2 runs, 2 distinct w:rPr
```

Of 22 genuine-Word paragraphs of ≥5 characters, **7 (32%) are split across
more than one run and 3 (14%) span runs with differing `w:rPr`** — and that
corpus is one-sentence probe documents, the simplest documents that exist. A
real two-page resume with an editing history will be worse, not better.

So: a string replace on `document.xml` finds nothing most of the time, and
when it does find something, writing over it destroys run boundaries.

### How much it costs to handle

Not much, and this is the good news. The handling is ~560 lines all in
(`ooxml-model.mjs` 218, `engine.mjs` 298, `docx-io.mjs` 43), of which the
model and the splice planner are the substance:

1. Walk the part with a depth-tracking tag scanner. Accumulate each
   paragraph's visible text while recording, per `<w:t>`, the byte offsets of
   its content and which run it belongs to. `w:delText`, `w:instrText` and
   the `mc:Fallback` branch are excluded from the visible text; `w:tab` and
   `w:br` contribute a character so offsets stay aligned.
2. Find the target span in that visible text — now an ordinary string index.
3. Map the span back to the overlapping `<w:t>` pieces.
4. Splice: the first piece keeps its prefix and receives the whole
   replacement, intermediate pieces become `<w:t/>`, the last piece keeps its
   suffix. `xml:space="preserve"` is written on every piece we rewrite.
   Nothing else in the file is touched, and no XML is ever reserialized.

That last point is deliberate and load-bearing. Parsing `document.xml` into a
DOM and serializing it back is itself a formatting risk — namespace prefixes,
attribute order, self-closing-tag style and whitespace are all things Word
wrote on purpose, and general-purpose serializers normalize them. Byte
splicing is why "parts changed on disk" reads `["word/document.xml"]` and
nothing more.

### Affix trimming is the highest-leverage optimisation

A tailoring edit rarely rewrites a whole sentence; it inserts a clause or
swaps a verb. Trimming the shared prefix and suffix (backed off to a word
boundary) and splicing only the differing middle shrinks the span, and a
smaller span crosses fewer runs. Measured over all 13 edits
(`out/policy-comparison.txt`):

```
policy            applied  refused  spans mixed rPr  avg runs spanned
first-run             13        0            8/13              3.85
trim-affixes          13        0            3/13              1.69
refuse-on-mixed        5        8            8/13              3.85
```

`refuse-on-mixed` — refuse any edit whose span crosses differently formatted
runs — is the "safe" policy and it is **not shippable**: it refuses 8 of 13
perfectly ordinary edits, including *every* edit on the Google Docs export
and *both* edits on the two-column resume. Build `trim-affixes`, accept the
residual formatting loss, and tell the user about it.

---

## Per-fixture results

Full logs: `out/results-trim-affixes.txt` (recommended policy),
`out/results-first-run.txt`, `out/results-refuse-on-mixed.txt`,
`out/results-unscoped.txt`. Edited files are in `out/`, one per policy.

### 1. Plain single column — `1-plain-single-column.docx`
15 paragraphs with text, 8 of them split across more than one run, max 5 runs
in one paragraph.
Three edits: a summary rewrite spanning 5 runs split by a `w:proofErr` pair;
a bullet with a bold `18%` inside the replaced span; a bullet whose run
boundary falls mid-word (`Coordinat|ed`).
**Result: all applied, clean.** With affix trimming, two of the three edits
collapsed to a single run and lost no formatting at all. This shape is the
easy case and it is genuinely easy.

### 2. Two-column via `<w:cols w:num="2">` — `2-two-column-cols.docx`
**Result: both edits applied, file clean — but this is the shape where
"valid" and "looks right" come apart furthest.** There is no structural
marker saying which column a paragraph sits in; Word decides at layout time.
Estimated body text went 15 → 16 lines on a deliberately-lengthened edit. One
extra line at the bottom of column one pushes a line into column two, which
pushes a line off the page. The engine cannot see this and no validity check
can detect it. Preflight flags the document `edit-with-warning`.

### 3. Table layout — `3-table-layout.docx`
Everything, including the name, lives inside a 2-column fixed-layout table.
Two edits, one spanning 5 runs with 2 distinct `w:rPr` (two bold metrics
inside the span), one split by a `w:proofErr` pair.
**Result: both applied, clean, and this is the *second* easiest shape, not a
hard one.** Fixed-width cells grow vertically and never clip; estimated line
counts were unchanged (10 and 16). The caution in Nicole's spec about tables
being fiddly does not match what happened — tables behave better than a
two-column flow, because the layout is explicit in the file rather than
decided at render time. The real table hazard is a table sized to fill
exactly one page, where growth pushes to page two.

### 4. Text boxes — `4-text-boxes.docx` — **the hard shape**
Three separate problems, all real:

- **The same text physically exists twice.** Word writes a text box as
  `mc:AlternateContent`: the body appears once under `mc:Choice`
  (DrawingML) and again, verbatim, under `mc:Fallback` (VML). *Verified on
  genuine Word output, not assumed.* Two consequences. (a) A naive
  "replace the first occurrence" engine edits one copy and leaves the other
  stale, so the document disagrees with itself — Word 2010+ renders the
  Choice branch, but older Word, several third-party readers and some ATS
  text extractors read the Fallback copy, which still has the old wording.
  (b) Text extraction sees text-box content twice: a naive walk of this
  document yields 18 paragraphs where there are 12. That would duplicate
  text-box content in the AI prompt and let the reviewer approve the same
  sentence twice. The engine must exclude `mc:Fallback` when *reading* and
  include it when *writing*.
- **Fixed-height clipping.** The header box has `cy` with no
  `<a:spAutoFit/>`, i.e. ~79pt of inner height holding ~64pt of text — about
  one line of slack. Replacing the role line with a tailored headline took
  the estimate to 80.5pt. That content is clipped: not drawn on screen, not
  printed, still in the file. **No error anywhere.** (The clipping was an
  **estimate** from `layout.mjs` at the time, carrying the spike's own caveat
  that its magnitudes are untrustworthy. It was **confirmed by Nicole opening
  the file in Word on 2026-12-16** — ticket comment #2, her words: "squished…
  almost illegible". The finding is sound; it just was not demonstrated by
  the evidence on this branch at the time it was written.)
- **The silent wrong edit.** Run with `--unscoped` (text matching instead of
  a paragraph handle), the headline edit matched **3 sites** instead of 2,
  because "Technical Program Manager" also occurs inside the body heading
  "Technical Program Manager, Thessaly Robotics". The output heading reads:

  > "Senior Technical Program Manager — Hardware Platform Delivery, Vendor
  > Management and Multi-Site Launch Coordination, Thessaly Robotics — 2020–2026"

  A change the user never saw and never approved, in a file that opens
  perfectly and passes every validity check. `out/4-text-boxes.unscoped.docx`
  versus `out/4-text-boxes.trim-affixes.docx`. **This is the worst failure
  mode found in the whole spike** — worse than a corrupt file, because
  nothing reports it. Fixed by addressing edits as `{part, paragraphIndex}`.

### 5. Google Docs export — `5-google-docs-export.docx`
**Hand-built synthetic imitation** of Google Docs' export habits (built from
`build-fixtures.mjs` lines 355–424 with no source document). Google's habits
differ from Word's: no `w:rsid*` attributes, no `w:proofErr`, a full explicit
`<w:rPr>` written on every single run, `xml:space="preserve"` on nearly every
`<w:t>`, and a split at every formatting boundary.
**Result: all three edits applied, clean, and the easiest shape to handle
correctly** — Google does not split mid-word, so the census showed zero
mid-word boundaries against nine across the Word-shaped fixtures.

That last claim is **circular**: "Google does not split mid-word" is measured
against a fixture this spike wrote to imitate Google, so it reports the
fixture author's construction, not Google's real behaviour. The only genuine
Word corpus in the spike is the `mammoth` package's test data.
Two Google-specific findings:
- Because every run carries a separately-written but identical-looking
  `rPr`, naive `rPr` comparison over-reports formatting differences. Compare
  normalized `rPr`, not raw strings.
- Google wraps links in `<w:hyperlink>`, so runs inside one sentence are not
  siblings. The edit inserting " and Airflow" right after the hyperlinked
  "dbt" absorbed the hyperlink run: the inserted words inherit the link. The
  engine detects and reports this (`intoHyperlink=true`); it should refuse
  or split the run rather than extend the link.

---

## The failure mode — the product question

**It is not a corrupt file. Nicole's step 8 assumption is correct.**

Four distinct failure modes exist, in increasing order of how much they
should worry her:

1. **Fails to open at all.** Reached only by producing an invalid zip or
   malformed XML. Byte splicing cannot do that: the only bytes changed are
   inside a `<w:t>` element's text content, and the new text is XML-escaped.
   Across every run of every policy: `zip integrity ok`, `every XML part
   well formed ok`, no reader warnings. **Not observed once.**
   The real corrupt-file risks live upstream of the engine: a resume that was
   never a `.docx` (the upload accepts `.pdf`/`.doc`/`.docx` today and the
   API does no content-type validation). A PDF, a legacy OLE2 `.doc` and an
   empty file are all rejected at unzip with "invalid zip data", which is a
   clean rejection — but a zip *without* `word/document.xml` reads back as an
   empty string rather than throwing, so the engine must assert part presence
   explicitly or it will cheerfully report "a resume with no text"
   (`out/guard-test.txt`).
2. **Opens, formatting slightly off.** The common case, and the one her flow
   already handles: intra-sentence bold/italic lost, or a line of reflow.
3. **Opens, text clipped out of sight** — fixed-height text boxes. The file
   is valid, the text is in it, Word simply doesn't draw it. A preview that
   round-trips through the same renderer Word uses would show this; anything
   less would not.
4. **Opens, looks perfect, says something the user never approved** — the
   unscoped-matching bug. Avoidable, but only by design, and it fails *in
   the direction of looking fine*.

So her three recovery paths are aimed correctly. One amendment: **"try a
tighter version" is the right first-line fix and should be offered
proactively**, not only after the user says "looks off". Nearly every
layout problem found here is a length problem. Where preflight sees a
fixed-height text box or a multi-column section, generating the tight
version first — or constraining the AI to the original character count ±5%
for those paragraphs — removes most of the failure surface before the user
ever sees it.

One addition worth a ticket: **report-to-developer must attach the
original file, not only the broken preview.** Without the input there is
nothing to reproduce against.

---

## What to build on, and what it cannot do

**Build on raw OOXML surgery.** Specifically: `fflate` for zip (MIT, v0.8.4,
published 2026-12-07, zero dependencies) plus the run-model and
splice logic prototyped here. No XML library at all — the whole
point is not to reserialize.

What it cannot do: it cannot render. It has no idea what the document looks
like. Every layout consequence in this report is an *estimate* from
`layout.mjs`, which assumes a 0.5em average glyph advance and a 1.15em line
box. Good enough to answer "does this plausibly overflow a hard-height box",
nowhere near good enough to be the preview in step 6.

Licence and maintenance of everything considered:

| | licence | latest | published | verdict |
|---|---|---|---|---|
| **fflate** | MIT | 0.8.4 | 2026-12-07 | **recommended.** Zero deps. Pre-1.0 — pin exactly. |
| jszip | MIT **or** GPL-3.0-or-later | 3.10.2 | 2026-09-08 | works; dual licence needs a decision, and it is heavier |
| mammoth | BSD-2-Clause | 1.13.1 | 2026-12-05 | reader only. Used here for independent verification; worth keeping as a dev dependency for exactly that. |
| docx (dolanmiu) | MIT | 9.17.0 | 2026-12-15 | **ruled out.** A writer. Cannot read an existing document, so "edit in place" becomes "rebuild from scratch", which is the formatting loss we are trying to avoid. |
| docxtemplater | MIT core | 3.71.3 | 2026-12-11 | **ruled out for the engine**, but its run-splitting handling is the closest prior art and worth reading. Template-driven: needs `{tags}` placed in the document beforehand, which a user's own resume does not have. Several of its modules are separately licensed and paid. |
| docx-templates | MIT | 4.15.1 | 2026-11-24 | same shape, same reason |
| LibreOffice headless | — | — | — | **ruled out for editing** (it reflows and renormalizes the document, which is the opposite of the requirement) but it is the leading **preview** candidate — see the preview ticket below. |

**Nothing in this repo already does any of this.** `apps/api` parses resumes
by sending the PDF bytes straight to Claude as a native `document` block
(`apps/api/src/resumes/analysis.ts`, `buildPdfDocumentBlock`) — a deliberate
choice to avoid a text-extraction dependency. Matching reuses that same block
(`apps/api/src/matching/scoring.ts`). There is **no** docx handling, no zip
library, no XML library in any workspace package. So there is no parallel
document stack to avoid duplicating; there is no document stack at all. Note
the consequence: `analysis.ts` skips non-PDF uploads outright
(`unsupported_content_type`), so today a `.docx` resume gets **no** suggested
titles and **no** match score. That is a prerequisite problem for the epic,
not a detail — a tailored-resume flow whose input is a `.docx` is tailoring a
file the scorer currently refuses to score.

---

## What this spike could NOT determine

Said plainly, because it matters:

1. **Whether these files open in Microsoft Word.** No Word, no LibreOffice in
   this container. Every check here is structural (zip integrity, XML
   well-formedness, independent-reader round trip, byte-level part
   diffing). Word is stricter than any of them — it enforces schema child
   order and rejects some zip layouts. *Cost to close: minutes.* Ten files
   are committed under `spikes/7506927-docx/` — five originals and five
   `.trim-affixes.docx` outputs. Nicole opens them on her Mac. If the
   originals open and the edited ones open looking nearly identical, the
   answer above holds; if an original does not open, my fixture generator is
   at fault and the conclusions still stand on the engine; if an original
   opens and its edited twin does not, the engine is wrong and I want to
   know immediately. **This is the single highest-value thing to do before
   building anything.**
2. **How often run splitting occurs in real resumes.** The 35% figure in the
   fixture census is meaningless as a frequency claim — I put those splits
   there on purpose. The genuine-Word figure (32% multi-run, 14%
   mixed-`rPr`) is real but the corpus is 22 one-sentence probes, not
   resumes. *What would close it:* run `runStats` over a handful of real
   resumes. Nicole's own four or five, locally, never committed, would
   settle it in an afternoon. I did not and will not pull them from the
   `jobsearch` database.
3. **Real wrapped-line counts.** `layout.mjs` is an estimator, explicitly.
   Where it says "overflows by 1.3pt" the truth could be "fits" or
   "overflows by a whole line". The direction of the finding is sound; the
   magnitude is not trustworthy.
4. **Headers, footers, footnotes.** The engine handles those parts
   (`textCarryingParts` covers `header*.xml`, `footer*.xml`, `footnotes.xml`,
   `endnotes.xml`) but no fixture exercises them. Resume contact details
   frequently live in a header. Untested.
5. **Tracked changes and content controls.** Preflight detects and blocks
   both; what an edit would actually do to such a document is untested,
   because the answer is "don't".

---

## Remaining work, as tickets

Estimates are relative sizes, not hours.

1. **`task` / moderate / sonnet — OOXML package read-write + paragraph
   model.** `fflate` dependency, the depth-tracking scanner, the
   character-indexed paragraph model, part write-back with byte-identical
   passthrough. Lift `docx-io.mjs` + `ooxml-model.mjs` out of this spike and
   put them under test. Acceptance: all five committed fixtures parse to the
   expected paragraph text and round-trip byte-identically through a no-op
   edit.
2. **`task` / moderate / **opus** — the splice engine.** Affix trimming,
   `mc:Choice`/`mc:Fallback` twin synchronisation, `xml:space` handling,
   hyperlink-absorption refusal, tab/break refusal, XML escaping. Subtle
   correctness over byte offsets in a user's own file: `opus`, and the
   fixtures become the test suite. Acceptance: the 13 edits in `edits.mjs`
   apply with the measured run/`rPr` figures, and mutating any one of them
   fails a test.
3. **`task` / easy / sonnet — preflight and the per-resume verdict.** Lift
   `preflight.mjs`. Blocks tracked changes and content controls; warns on
   fixed-height text boxes, multi-column sections, fields, footnotes. Also
   the input guard: assert `word/document.xml` exists rather than reading it
   as empty, and reject non-zip uploads with a message the UI can show.
   Feeds the review UI's "we can/can't tailor this one".
4. **`task` / moderate / sonnet — stable paragraph handles through the review
   round trip.** Extraction returns `{part, paragraphIndex}`; the AI sees
   text, the approval comes back carrying the handle, the engine edits by
   handle and never by text match. Includes the invariant that no edit may
   add or remove a paragraph, which is what keeps indices valid.
   **Non-negotiable**; its absence is the silent-wrong-edit bug.
5. **`design` / moderate / **opus** — the preview (step 6), as its own
   decision.** The engine cannot render, so "preview" needs a decision, and it
   is the piece most likely to reshape the epic. Options: LibreOffice
   headless to PDF on the server (accurate-ish, a heavyweight dependency on
   Railway, and a whole new attack surface for user files); a text-level diff
   view (cheap, honest, but shows nothing about clipping or page breaks — the
   failure modes that actually happen); or no preview, download-and-look
   (closest to her "fix it myself" path, weakest hook at step 3). Worth
   noting: a text-diff preview cannot show failure modes 3 and 4 at all, and
   those are the dangerous ones.
6. **`task` / easy / sonnet — length-constrained regeneration ("try a tighter
   version").** Needs the preflight verdict and the original character counts
   per edited paragraph. Should be offered *before* failure wherever
   preflight reports a hard-height container, not only after.
7. **`chore` / trivial / haiku — accept `.docx` through the existing resume
   pipeline.** Today `analysis.ts` skips anything that is not a PDF, so a
   `.docx` resume has no suggested titles and no match score. The epic needs
   `.docx` resumes to be first-class before tailoring them means anything.
   Needs its own design decision (convert to PDF for Claude? extract text
   with the new model and send text?), so possibly `design`/`sonnet` rather
   than a chore.
8. **`chore` / trivial / haiku — verify in Word.** Open the ten committed
   files on a Mac. Record the result as a comment on this ticket. Blocks
   nothing formally, and should still happen first.

Items 1–4 are the engine and are genuinely tractable — the prototype here is
most of the algorithm. Item 5 is the open question that could still reshape
the epic.

---

## Recommendation on "Requiring .docx"

**Require it. Her reasoning holds, and the spike strengthens it rather than
weakening it — but require it with a visible caveat, not as a promise.**

Engaging with the reasoning she actually gave. She wants `.docx` because she
did not want people copy-pasting into their own resumes on their machines
"like I did in my other app" — she wanted inline editing that keeps
formatting. The spike says that is achievable, on all five shapes, including
the two she was most worried about. The worry in her spec was that fancy
layouts "can get fiddly" and that the feature might only work on plain
resumes. **That turned out to be wrong in an interesting way.** The thing
that varies is not whether the edit works — it worked every time, on every
shape — but whether the result still *looks* right, and the risk there is
driven almost entirely by **text length**, not by layout sophistication.
Tables, the shape she flagged, were the second-easiest. A two-column flow,
which looks simpler, is riskier. The dangerous construct is narrow and
specific: a **fixed-height text box**, which is one preflight check away from
being detected before anyone sees a broken file.

So the case for requiring `.docx` is stronger than she thought, not weaker.

Three things she should hear before she commits:

- **It is not all-or-nothing, and should not be.** Preflight already sorts
  resumes into safe / warn / refuse on structure that is readable in seconds.
  Requiring `.docx` is a requirement for *the tailoring feature*, not for
  using the app, and the UI can say "we can tailor this one" per resume.
  That is a much easier promise to keep than "upload a .docx and we'll
  tailor it".
- **Nothing here says PDF resumes should be rejected.** A PDF cannot be
  edited in place — not with this approach, not with any approach that keeps
  the user's formatting — but PDF is what people actually send to employers,
  and the rest of the app already prefers it (the scorer and the title
  suggester read PDFs natively and currently *skip* `.docx`). The coherent
  shape is: any format to use the app, `.docx` additionally to get the
  tailor button. Which also means ticket 7 above is a prerequisite, not a
  nicety.
- **The one thing that could still change this answer** is Word refusing to
  open the output. That is ten minutes with the committed files on her Mac.
  Until then the recommendation is "require it", held at the confidence of a
  structural verification rather than a visual one, and I would not start the
  engine ticket before she has opened them.

---

## Files

```
fixtures/            the five resumes (invented data; audit list in out/)
out/                 edited outputs, one set per policy, plus every log
  results-trim-affixes.txt     <- the recommended policy, full log
  results-first-run.txt        <- whole replacement into the first run
  results-refuse-on-mixed.txt  <- refuses mixed-formatting spans (8/13 refused)
  results-unscoped.txt         <- text matching: the silent wrong edit
  policy-comparison.txt        <- the three policies side by side
  census-real-word.txt         <- run splitting in GENUINE Word output
  preflight.txt                <- per-fixture hazard verdicts
  guard-test.txt               <- what happens on a PDF / .doc / empty file
  second-pass.txt              <- re-editing a file the engine produced
  fixture-text-audit.txt       <- every visible string, for the data audit

docx-io.mjs          zip read/write, byte-identical passthrough
ooxml-model.mjs      the depth-tracking scanner and paragraph model
engine.mjs           extraction, run census, splice planner, affix trimming
preflight.mjs        hazard detection and the per-document verdict
layout.mjs           crude line-count estimator (read its honesty note)
validate.mjs         zip / XML / independent-reader / byte-diff checks
build-fixtures.mjs   regenerates fixtures/ deterministically
fixture-dsl.mjs      the DSL used to place run splits on purpose
fixture-parts.mjs    shared OOXML boilerplate
edits.mjs            the 13 approved edits, each annotated with what it tests
run-spike.mjs        the experiment:  node run-spike.mjs [--trim-affixes|--refuse-on-mixed|--unscoped]
compare-policies.mjs the policy table
census-real-word.mjs the genuine-Word census (needs an external corpus; see its header)
run-preflight.mjs    node run-preflight.mjs fixtures
guard-test.mjs       non-.docx input probes
second-pass.mjs      re-edit test
dump-text.mjs        regenerates the data audit list
probe-real.mjs       paragraph dump for any directory of .docx files
```

The fixture files' `docProps/app.xml` carries a boilerplate `Microsoft Office
Word / 14.0000` application string copied from Word's shape, so the fixtures
self-describe as Word output when they are script-generated. A future reader
checking metadata to verify provenance could be misled by it.

Not part of the pnpm workspace (`pnpm-workspace.yaml` globs `apps/*` and
`packages/*` only), so `pnpm -r build/test/lint` never sees it. Run
`npm install` inside this directory first.
