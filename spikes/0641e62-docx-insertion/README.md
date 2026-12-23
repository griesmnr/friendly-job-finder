# Spike 0641e62 — can we *add* content to a user's .docx?

Child of epic 491aaa0, second spike. Opened by Nicole's verdict on spike
7506927: *"these examples are not very complex in that they, remember we
might be not just editing bullets but we might be adding bullets and
expanding space."* Research only — no engine, no UI, no endpoint, no
migration, no Anthropic call was built here.

Spike 1 is not re-derived. Its OOXML groundwork, `fflate` choice, run-
splitting census and substitution prototype are taken as given; `docx-io.mjs`,
`ooxml-model.mjs`, `validate.mjs`, `layout.mjs`, `preflight.mjs` and
`substitute-engine.mjs` are lifted from it, with the three small extensions
to `ooxml-model.mjs` an insertion needs marked in its header.

**Everything in `fixtures/` is invented.** Names, employers, schools, emails
and phone numbers are made up; emails use the RFC 2606 reserved
`example.com` domain and phone numbers the 555-01xx range reserved for
fiction. No real resume was read. Nothing was read from, derived from or
written to the `jobsearch` database, no dev server was touched, and
`/workspace/docx-samples/` (where spike 1 left its files) contained only
spike 1's own synthetic fixtures. `out/fixture-text-audit.txt` lists every
visible string in all seven fixtures *and* all fourteen outputs;
`out/data-scan.txt` is a pattern scan of the same for credentials, real mail
domains, connection strings and non-fictional phone numbers — zero findings.

---

## The answer: YES, WITH CONSTRAINTS — and the constraints are different
## ones from substitution's

**Mechanically, insertion is the easier of the two operations.** That is the
headline and it was not what I expected going in. Sixteen insertions across
seven layout shapes, one refused by design. Every output file: valid zip,
every XML part well formed, `w:pPr`/`w:rPr` child order schema-correct,
independent reader (mammoth) reads it with no warnings, every inserted
sentence present, paragraph count up by exactly the expected number, and the
only byte that differs anywhere in the package is `word/document.xml`.
Numbering did not restart anywhere; no `w:startOverride` or `w:lvlOverride`
was created.

Insertion is mechanically easier than substitution for one structural
reason. A substitution has to reach *inside* a paragraph, across an arbitrary
number of `<w:r>` runs that Word split for reasons of its own, and write over
a span — which is why spike 1 needed a character-indexed run model, affix
trimming, and three formatting policies, and why it still loses intra-
sentence bold. An insertion writes a *whole new sibling element* after
`</w:p>`. It never touches a run boundary, so it cannot destroy one. It
cannot land in the wrong container, because the splice point is inside
whatever element the anchor lived in. It cannot absorb a hyperlink —
spike 1's fixture-5 problem — because a new `<w:p>` is a new scope
(`out/extras.txt` §5 verifies this on the same hyperlinked bullet).
It loses no formatting, because there is no existing formatting to lose.

**What is harder is everything downstream of the mechanism.** The real
constraints, in the order they matter:

1. **Vertical space is the whole risk, and insertion always consumes it.**
   Spike 1 measured that layout risk tracks text length rather than layout
   sophistication. Insertion is the limit case of that finding, and it bit in
   three of seven shapes: a fixed-height text box, a fixed-height table row,
   and a one-page resume. Two of those three fail **silently** — the content
   is in the file, valid, and simply not drawn.

2. **Properties must be CLONED from the anchor, not synthesized.** A new
   bullet needs `w:pStyle`, `w:numPr` (both `ilvl` *and* `numId`), `w:ind`,
   `w:spacing`, `w:contextualSpacing` and the paragraph-mark `w:rPr`. Copy
   the anchor's `<w:pPr>` byte-for-byte and all of it is right by
   construction. See *Why cloning, specifically* below — this is load-bearing
   and the three `NAIVE-*` files exist to make the failure visible.

3. **Insertion breaks the invariant spike 1's safety rests on.** Spike 1's
   engine is safe partly because *no edit may add or remove a paragraph*,
   which keeps `{part, paragraphIndex}` handles valid through the review
   round trip. Insertion adds one. Every handle at or after the insertion
   point shifts. Get this wrong and you get spike 1's silent-wrong-edit bug
   back, in a file that opens perfectly —
   `out/1-plain-colour.BUG-stale-handles.docx`, 3 of 4 insertions in a place
   the user never approved.

4. **Some anchors must be refused**, and the list is short and specific: a
   paragraph whose `w:pPr` carries a `w:sectPr` (inserting after it puts the
   content in the *next* section, under a different column count and page
   setup), and any paragraph inside `mc:Fallback`.

5. **A text-box insertion must be written twice** — `mc:Choice` and
   `mc:Fallback` — or the document disagrees with itself: Word 2010+ shows
   five lines in the box, an older Word or an ATS text extractor shows four.
   `out/extras.txt` §3 verifies both copies still match after the insertion.

6. **"Opens in Microsoft Word" is still not verified in this container.**
   No Word, no LibreOffice. Nineteen files are prepared for that check (see
   *Files for the Word check*). This is the same open item spike 1 had, and
   closing it is again the highest-value thing to do before building.

---

## Why cloning, specifically

Three reasons, and the third is the one that would have bitten a careful
implementer.

**It gets the numbering right.** `ListParagraph` — the stock Word list style
— carries **no numbering of its own**. The bullet comes from a `w:numPr` on
the *paragraph*. So "copy the style" is not enough:
`1-plain-colour.NAIVE-style-only.docx` has new paragraphs with the right
style, the right basic look, and no bullet glyph and no indent. They read as
body text sitting inside a bulleted list. Fixture 3 is the control that makes
this precise: its sidebar uses a custom `ResumeBullet` style that *does*
carry `w:numPr`, and there copying the style alone would have been
sufficient. So an implementation that tested only against a template like
fixture 3's would conclude "pStyle is enough" and ship something that breaks
on every Word-default resume.

**It gets Word's child order right for free.** `w:pPr`'s children are an
`xsd:sequence`, not an `xsd:all` — `w:numPr` must precede `w:spacing`, which
must precede `w:ind`, and so on. Word enforces it and offers to *repair* a
document that gets it wrong. Nothing else in this spike's toolchain notices:
zip checks, XML well-formedness and mammoth are all happy with any order.
`schema-order.mjs` transcribes the sequence from ECMA-376 and checks it, and
it is worth noting that **it found four order bugs in my own hand-written
fixtures** before it found none in the engine's output. Writing OOXML by hand
is exactly where this bug comes from; cloning sidesteps it entirely, because
the clone came from a document that was already in order.

**The run's `w:rPr` should come from the anchor's DOMINANT run, not its
first.** This one is easy to get wrong in a way that looks fine on plain
fixtures. Fixture 1's Skills lines are `[bold accent "Tools:  "][plain
"SQL, Python, …"]`. Inherit the *first* run's `rPr` and the new
"Certifications: …" line comes out entirely in bold accent colour, looking
like a label rather than like content. The engine picks the run covering the
most characters and logs when that differs from the first
(`anchor is 2 runs with DIFFERENT formatting` in `out/results.txt`).

---

## Per-fixture results

Full log: `out/results.txt`. Supplementary probes: `out/extras.txt`. All
seven fixtures carry theme fonts, a theme colour palette, accent-ruled
headings, shaded panels and four separate numbering definitions, which is
what Nicole asked for ("more complex in the coloring way"). Shapes 1–5 are
the same five spike 1 used, so the two spikes are comparable; 6 and 7 are new
and are the two the ticket singled out.

Vertical-space numbers come from `page.mjs`, which resolves the style chain,
numbering indents and direct properties properly but **estimates wrapping**
with a 0.50em average glyph advance. The direction of every number is sound;
the magnitude is not. Read its honesty note before quoting one.

### 1. Plain single column, in colour — the base case
Four additions: a bullet appended to a role's list (`numId` 1, `ilvl` 0), a
**second-level** bullet (`ilvl` 1), an item inserted into the **middle of a
decimal list** (`numId` 2), and an extra Skills line.
**All four applied, clean.** Body flow 517pt → 586.9pt of 684pt usable: still
one page with 97pt to spare. The decimal list went from 3 items to 4 with no
override written, so it renumbers rather than restarting. The `ilvl` 1
insertion carried its level. This shape is genuinely easy.

### 2. Two-column flow, in colour
One bullet into the flowing section; the flowing content went 18 wrapped
lines → 22, i.e. 347.6pt → 401.7pt, or ~174pt → ~201pt per balanced column.
**Applied, clean — and still the shape where "valid" and "looks right" come
apart furthest.** Nothing in the file says which column a paragraph lands in;
Word decides at layout time. An inserted bullet near the foot of column one
pushes a line into column two, which pushes a line off the page. The engine
cannot see this and no validity check can detect it. Preflight flags it
`edit-with-warning`.
**Also the refusal:** the second probe anchored on the banner paragraph whose
`w:pPr` carries the `w:sectPr`. Refused, as it must be — anything inserted
after it belongs to the two-column section, not the full-width banner.

### 3. Table layout, in colour
Two additions: a skill in the shaded fixed-width sidebar (bullet from the
*style*), a bullet in the main column.
**Both applied, clean, and this is again the second-easiest shape.** Fixed-
width cells grow downward and never clip — unless the row has an exact
height, which is fixture 6. The caution in the original spec about tables
being fiddly still does not match what happens: the layout is explicit in the
file rather than decided at render time, which is exactly what makes it
predictable.

### 4. Text boxes, in colour — **the shape Nicole rejected last time**
One line added inside the **fixed-height** header box; one into the autofit
box beside it. Both written to both the `mc:Choice` and `mc:Fallback` copies
(`sites: 2` in the log), and the two copies verified identical afterwards.

**The fixed-height box overflows: inner height 79.2pt, estimated content
69pt → 103.5pt. About 24pt, or two lines, with nowhere to go.** The autofit
box next to it grows and is fine. Same mechanism, same file, opposite
outcome, and the only difference is one `<a:spAutoFit/>`.

Reporting this as the ticket asks: **an insertion into a fixed-height text
box is the worst case in the whole spike, and it is worse than the
substitution Nicole already judged unacceptable, because it adds a whole line
rather than lengthening one.** Spike 1's substitution took that box ~1.3pt
over its limit; this takes it ~24pt over. Whatever she saw as "squished and
almost illegible" from 1.3pt, this is a larger dose of the same thing.

One thing I could not determine and she can: **whether Word clips or
squishes.** The box has `<a:noAutofit/>`, which per the spec means "draw it
and let it overflow/clip", and that is what I report — but her word was
"squished", which is the behaviour of `<a:normAutofit/>` (shrink text to
fit). If Word is in fact shrinking the text rather than clipping it, the
failure mode is *ugly-but-readable* rather than *content lost*, and that is a
materially better answer. I cannot tell from here. It is the single most
useful thing in her Word check after "does it open".

Growing the box is ticket 580cff3 and out of scope here. Worth noting for it:
the height lives in **three** places that must move together —
`<wp:extent cy>`, `<a:ext cy>` inside the Choice branch, and the
`height:NNpt` in the Fallback branch's VML `style` attribute. Changing one
produces a document that disagrees with itself.

### 5. Google Docs export, in colour
Two bullets, one of them anchored on the bullet containing the `dbt`
hyperlink.
**Both applied, clean.** Two findings:
- **Insertion does not absorb the hyperlink**, where spike 1's substitution
  did. Structural, not lucky: the new `<w:p>` is a sibling of the anchor, so
  it is outside the `<w:hyperlink>` element and cannot be inside one.
- **This is where forgetting the run's `w:rPr` is loudest.** Google writes a
  full explicit `rPr` on every run, so a new run with none falls back to
  `docDefaults` — a different size and colour from the text above and below
  it. `5-google-docs-export.NAIVE-no-rPr.docx` shows it.
- A third, for fixture 7's benefit: **not one of this document's 14
  paragraphs carries a `w:pStyle`.** Every heading is a plain paragraph with
  bold runs. That matters for orphaning, below.

### 6. Fixed-height table row — **the other fixed-height container**
A banner row and a content row, both `<w:trHeight w:hRule="exact">`. This is
more common in real resume templates than a text box: Word's own resume
templates and most bought .docx templates are built on exact-height rows.
Two additions, one into each cell of the content row.

**The shorter cell is fine; the taller cell clips.** The row is 192pt; the
main column's content was estimated at 183.3pt and is now 209.4pt. The
sidebar cell has room because the *other* cell sets the row height — so the
same insertion mechanism, in the same row, is safe on one side and lossy on
the other. **Preflight does not currently detect this at all**: it checks for
fixed-height text boxes and says nothing about `hRule="exact"`. That is a
concrete gap in spike 1's preflight, found here.

### 7. Already at the page boundary — the most common real shape
A one-page resume ending ~40pt (about three lines) from the bottom, plus
three new bullets across three roles. Not a stress test; an ordinary
tailoring pass.

**It becomes two pages.** 643.4pt → 695.5pt against 684pt usable: over by
~11.5pt. Exactly one paragraph lands on page two — *"B.A. Accounting,
Marrowfield College — 2015"* — leaving the *Education* heading as the last
thing on page one.

The orphan question has a more interesting answer than I expected. This
fixture's heading styles carry `<w:keepNext>`, so Word will move the
*Education* heading onto page two with its content rather than strand it —
the result is a two-page resume with a nearly-empty second page, which is bad
but not *broken*. **A resume whose headings are direct-formatted rather than
styled has no `keepNext` and will orphan.** Fixture 5 is exactly that shape,
and so is most of what people hand-build or export from Google Docs. So the
severity of a page-boundary insertion depends on something the engine can
read in advance — whether the headings are styled — which makes it
predictable rather than a surprise.

---

## The failure mode — the product question

The ticket asks which of four it is. **It is all four, and which one you get
is determined by the container, not by chance.** That is the most useful
thing in this report, because it means it is predictable.

| | failure | where it happened | detectable before generating? |
|---|---|---|---|
| 1 | **Fails to open at all** | **never observed**, across 14 outputs and every check | n/a |
| 2 | **Ugly but readable** | two-column reflow (fixture 2); a two-page resume (fixture 7) | yes, as a risk; not as a certainty |
| 3 | **Content clipped, silently** | fixed-height text box (4); exact-height table row (6) | **yes — both are a preflight check** |
| 4 | **Looks perfect, says something never approved** | stale handles (`BUG-stale-handles`) | not by checking; only by design |

**Nicole's step-8 recovery flow assumes mode 2, and for insertion that
assumption only holds if the engine refuses modes 3 and 4 outright.** Mode 1
did not happen and, as in spike 1, structurally cannot: the only bytes
written are a well-formed `<w:p>` whose text is XML-escaped and whose
properties are a verbatim copy of properties Word itself wrote. Mode 4 is
entirely avoidable, but only by design discipline, and it fails in the
direction of looking fine. Mode 3 is the one that should worry her: the file
is valid, the text is in it, Word just does not draw it, and no check short
of rendering can see it.

---

## This changes the recovery story, and it bears on 9b5435b

Nicole has pulled back on *"try a tighter version"* (9b5435b comment #2): the
user has just approved specific wording, and a length-bounded rerun hands
back wording they never approved, so it either re-opens the whole review or
overrides consent silently. The PM agrees. **Spike 1 leaned on that path as
the mitigation for length-driven breakage, and spike 1's own recommendation
was to offer it proactively. If it is unavailable, that mitigation is gone.**

**So: yes, explicitly, this spike's findings support predicting overflow
*before* generating, and that is now the stronger lever.** The reasons are
concrete rather than general:

- **The two silent failures are structurally visible in advance.** A fixed-
  height text box is `<wp:extent cy>` with no `<a:spAutoFit/>`. An exact-
  height row is `w:hRule="exact"`. Both are a regex away, both are known
  *before* a single word is generated, and both have a known capacity.
- **The quantity being predicted is simple and the engine already knows it.**
  Not "will this look right" but "how many lines can this container take".
  For a container with a hard height, a pre-flight budget — *this box has
  room for one more line; this row has room for none* — turns a silent
  clipping into a constraint on the generation. That is a budget the AI call
  can be given up front, and it does not touch consent at all, because
  nothing has been approved yet.
- **A pre-flight predictor is honest where a post-hoc retry is not.** It
  changes what gets *proposed*, before the user has agreed to anything. A
  length-bounded rerun changes what was *approved*. Those are different acts
  and only the first is free.
- **The accuracy bar is low in the useful direction.** `page.mjs` is crude
  and still separated the three safe shapes from the three risky ones
  cleanly. A predictor only has to be good enough to say "do not add a bullet
  to this container", and it can be conservative, because refusing to add one
  bullet to a hard-height header box costs the user very little.

What a predictor **cannot** do is the two-column case (fixture 2) or the page
boundary (fixture 7) with any precision, because both need real line
breaking. For those the honest options are a real renderer (the step-6
preview decision, spike 1's ticket 5) or telling the user the risk up front.

---

## Recommendation: should insertion be in v1 at all?

**Ship substitution-only first, and make insertion the second release of the
feature.** Not because insertion does not work — it works better than
substitution does — but because of what each one risks when it goes wrong,
and because the mitigation the spec relied on has just been withdrawn.

The case, in the order it convinced me:

1. **Substitution is bounded; insertion is not.** A substitution mostly
   replaces n characters with n±20. An insertion always adds a whole line,
   and a resume is a layout at capacity by construction — people trim until
   it fits and then stop. Fixture 7 is not an edge case, it is the modal
   resume, and three ordinary bullets pushed it to two pages.
2. **Insertion's worst outcomes are the silent ones.** Of the shapes tested,
   substitution had one silent failure (the fixed-height box, marginal, ~1pt
   over) and insertion had three (the box ~24pt over, the exact-height row
   clipped, the page boundary crossed). Shipping substitution first ships the
   version whose failures are mostly visible.
3. **"Try a tighter version" is gone as a safety net** (9b5435b), and it was
   spike 1's answer to exactly this. Insertion without it needs the pre-
   flight predictor, which is new work and is not a small ticket.
4. **The engine work is shared, so nothing is wasted.** Insertion needs
   `clone-the-pPr` (small), the twin-write (already needed for text boxes),
   and the handle-ordering rule (needed anyway the moment anything adds a
   paragraph). Shipping substitution first does not build the wrong thing;
   it builds the same thing in a safer order. But item 4 of spike 1's ticket
   list — "no edit may add or remove a paragraph" — must be written as a
   *temporary* invariant with the ordering rule already designed, or it will
   be load-bearing in a way that is expensive to remove.
5. **It degrades honestly.** "We can reword your bullets to match this job"
   is a complete, useful feature and it is most of the match-score gain.
   "We can also add new bullets" is a visible, separable increment.

**What would change my mind, and she is the only one who can tell me:** if
she opens `4-text-box-colour.INSERTED.docx` and `6-exact-height-row.INSERTED.docx`
and finds Word *squishes* rather than clips, then insertion's worst failure
is ugly-but-readable, her step-8 flow covers it, and the argument for holding
it back is much weaker. I would then say ship both, with preflight refusing
only hard-height containers.

**A middle option that is better than either, if she wants insertion in v1:**
ship insertion but **only where the container cannot clip and the page has
room** — that is, refuse it in fixed-height text boxes and exact-height rows,
and refuse it (or warn hard) where preflight says the document is within two
lines of a page boundary. On this corpus that permits insertion on fixtures
1, 2, 3 and 5 and refuses it on 4, 6 and 7. The refusals are computable
before anything is generated and can be shown in the review UI as *"we can
reword this resume but not add to it"*, which is the same per-resume
promise spike 1 recommended for `.docx` generally.

---

## What this spike could NOT determine

1. **Whether these files open in Microsoft Word, and whether a fixed-height
   container clips or squishes.** No Word, no LibreOffice here. Nineteen
   files are in `/workspace/docx-samples/spike2-insertion/` with a
   `HOW-TO-READ-THESE.txt`. *Cost to close: twenty minutes on her Mac.*
2. **Real wrapped-line counts.** `page.mjs` resolves styles and indents
   properly but estimates wrapping. Where it says "over by 11.5pt" the truth
   could be "fits" or "over by a line". It is good enough to rank the shapes
   and not good enough to be a preview. Unchanged from spike 1 and
   unchangeable without a renderer.
3. **What Word does with `w:keepNext` at a real page break.** The orphan
   analysis in `out/extras.txt` §1 is reasoned from the spec, not observed.
4. **Insertion into headers, footers and footnotes.** The engine addresses
   those parts (`textCarryingParts` covers them) but no fixture exercises
   one. Resume contact details frequently live in a header. Same gap spike 1
   had.
5. **Inserting a paragraph that is not a simple text line** — a nested list,
   a table row, an image. Only `<w:p>` with a single text run was tested, and
   that is all a tailored bullet needs, but "add a new role" or "add a new
   skills table row" is a different and untested job.
6. **How often real resumes use a hard-height container.** Fixtures 4 and 6
   exist because templates do this, but the frequency is a guess. Her own
   .docx files, read locally and never committed, would settle it.

---

## Remaining work, as tickets *(for the PM to file — this spike files none)*

1. **`task` / moderate / sonnet — paragraph insertion in the engine.** Clone-
   and-sanitise the anchor's `w:pPr` (strip `w:sectPr` and `w:pPrChange`),
   inherit the dominant run's `w:rPr`, splice after the anchor's `</w:p>`,
   mirror into the `mc:Fallback` twin for text-box anchors, refuse `sectPr`
   anchors and `mc:Fallback` anchors. Lift `insert-engine.mjs`. Acceptance:
   the 17 insertions in `insertions.mjs` reproduce the logged results, and the
   three `NAIVE-*` policies are kept as negative tests.
2. **`task` / moderate / **opus** — handle ordering and the review round
   trip.** THE NON-NEGOTIABLE ONE, and it supersedes item 4 of spike 1's
   list rather than sitting beside it. Resolve every handle against the
   pristine document; apply all substitutions first; apply insertions bottom-
   up; never interleave. `out/extras.txt` §6 and
   `1-plain-colour.BUG-stale-handles.docx` are its test cases. Its absence is
   a silent wrong edit in a file that opens perfectly.
3. **`task` / easy / sonnet — preflight: detect exact-height table rows.** A
   gap found here. `preflight.mjs` checks for fixed-height text boxes and
   says nothing about `<w:trHeight w:hRule="exact">`, which is the more
   common hard-height container in real templates. Also surface a per-
   container *line budget*, not just a boolean.
4. **`design` / moderate / **opus** — the pre-flight overflow predictor**, as
   its own decision, and the piece 9b5435b now depends on. How much capacity
   does each container have, what does the AI call get told, and what does the
   review UI say when the answer is "none". Depends on 3.
5. **`task` / easy / sonnet — schema child-order check in CI.** Lift
   `schema-order.mjs` and run it over every engine output in the test suite.
   It is the only Word-strictness rule this stack can test, it costs nothing,
   and it found four real bugs in hand-written XML in this spike alone.
6. **`chore` / trivial / haiku — verify in Word.** Open the nineteen files in
   `/workspace/docx-samples/spike2-insertion/`. Record the result as a comment
   on 0641e62. Answer the clip-or-squish question. Blocks nothing formally and
   should happen first.
7. Feeds **580cff3** (grow the text box): the height lives in three places —
   `<wp:extent cy>`, `<a:ext cy>`, and the VML `height:NNpt` in the
   `mc:Fallback` branch — and all three must move together.

---

## Files

```
fixtures/            the seven resumes (invented data; full audit in out/)
out/
  results.txt              the main experiment, per fixture, per insertion
  extras.txt               six supplementary probes (page breaks, columns,
                           text-box twins, second pass, hyperlink scope, and
                           the substitution+insertion ordering rule)
  fixture-text-audit.txt   every visible string in every fixture AND output
  data-scan.txt            credential / real-data pattern scan: zero findings
  *.INSERTED.docx          the recommended `clone` policy, one per fixture
  *.NAIVE-*.docx           the three wrong inheritance policies
  *.BUG-stale-handles.docx the silent-wrong-place bug
  *.COMBINED*.docx         substitution and insertion in one pass, both orders
  *.SECOND-PASS.docx       re-inserting into a file the engine itself wrote

insert-engine.mjs    THE SUBJECT: clone-and-splice paragraph insertion
insertions.mjs       the 17 approved insertions, each annotated with what it
                     tests, every anchor a {part, paragraphIndex} handle
page.mjs             vertical-space estimator (read its honesty note first)
schema-order.mjs     ECMA-376 w:pPr / w:rPr child-order check
build-fixtures.mjs   regenerates fixtures/ deterministically
fixture-parts.mjs    theme, styles, four numbering definitions
fixture-dsl.mjs      the DSL (lifted from spike 1, extended)
run-spike.mjs        the experiment:        node run-spike.mjs
extras.mjs           the supplementary probes: node extras.mjs
run-schema-order.mjs node run-schema-order.mjs fixtures
dump-text.mjs        node dump-text.mjs fixtures   (paragraph handles + audit)
scan-data.mjs        node scan-data.mjs            (the data-handling check)

LIFTED FROM SPIKE 7506927, do not fork:
docx-io.mjs          zip read/write, byte-identical passthrough
ooxml-model.mjs      paragraph model (+3 extensions, marked in its header)
validate.mjs         zip / XML / independent-reader / byte-diff checks
layout.mjs           spike 1's text-box estimator
preflight.mjs        hazard detection and the per-document verdict
substitute-engine.mjs  spike 1's substitution engine, unmodified
```

Not part of the pnpm workspace (`pnpm-workspace.yaml` globs `apps/*` and
`packages/*` only), so `pnpm -r build/test/lint` never sees it. `npm install`
inside this directory first, or copy `node_modules/` from spike 1's — the
dependencies are identical (`fflate` 0.8.4, `mammoth` for verification only).

## Files for the Word check

`/workspace/docx-samples/spike2-insertion/` — nineteen .docx files plus
`HOW-TO-READ-THESE.txt`, which tiers them (four pairs that matter, three that
are supporting, four deliberately-wrong diagnostics) and says what to look
for in each. **That folder is outside this worktree and is gitignored, so it
survives the worktree being removed** — it is the same place spike 1 left its
files. The same files are also committed under `out/` on this branch, so they
are recoverable from git if the folder is cleared.
