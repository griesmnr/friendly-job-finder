# Ticket 8d85c3d — donor selection for inserted-bullet pPr

Fixes `spikes/0641e62-docx-insertion/insert-engine.mjs`'s `applyInsertions`/
`buildParagraph` (policy `"clone"` only). The anchor (where the new
paragraph is spliced) and the donor (whose `<w:pPr>` it clones) are now two
separate decisions — see `selectDonor`'s header comment there for why, and
`diagnose.mjs` / `verify-real-outputs.mjs` here for how this was measured
rather than assumed.

## Diagnosis (measured, before any code changed)

`diagnose.mjs` groups a document's own bullet lists (same rule as
`edit-plan.mjs`'s RULE B: maximal consecutive paragraphs sharing a `w:numId`,
`mc:Fallback` twins excluded) and prints each item's `pPr` shape — spacing
values, style, numId/ilvl, `w:contextualSpacing`, `w:sectPr` — never any text.

- **`nicole-1-tech.docx`**: 8 bullet lists. In **the 6 lists rule B actually
  exercises** (`edit-plan.mjs` takes `maxLists = 6`, so lists 0–5), the FIRST
  item carries a unique `w:spacing/@w:before` — the title-to-bullets
  separator — and the LAST item carries a unique `w:spacing/@w:after` **and**
  a `w:sectPr`, one section per job. Where an interior exists, interior items
  are near-uniform and distinct from both edges. Because the last item of
  every one of those 6 carries `w:sectPr`, the engine's existing sectPr
  refusal forces a retry one item earlier on all of them. In a list with ≥3
  items that retry lands on an interior item (no bug). In the document's
  2-item lists it lands on the FIRST item — simultaneously "the retry target"
  and "the one true edge with the title-separator spacing" — which is exactly
  hypothesis **(A)**: the short-list degenerate case, arriving as the *common*
  case because this document sections every job.

  **Correction to this spike's earlier write-up**, which said "every one of
  its 8 bullet lists". That is wrong for 2 of the 8 and the accurate phrasing
  is the one above: list 0's FIRST item matches its interior (`before="0"`),
  and list 7 carries `after` on its FIRST item and no `w:sectPr` at all. The
  conclusion is unaffected — rule B never reaches either — but the claim as
  stated was broader than the measurement.
- **`friend-1.docx`** (table layout): **no list anywhere carries
  `w:spacing/@w:before` greater than 0** — hypothesis (B), "every bullet
  carries it", is **false** here. But several lists' true LAST item carries
  a nonzero `w:spacing/@w:after`, and **no list has `w:sectPr`**, so the
  engine's direct rule-B insertion (anchor = true last item, no refusal)
  succeeds every time. The donor was then the anchor itself — the correct
  choice for the NEW paragraph's own after-spacing, but the engine never
  touched the ANCHOR's own now-stale after-spacing once it stopped being
  last. That is the symmetric case, live, not merely "possible."

Neither document supports "every bullet carries it" as the general
mechanism; both support "the mechanism is EDGE formatting landing on an
anchor that the chosen insertion point happens to make into an edge of the
*new* arrangement" — which is what the fix targets.

## Decision

**Modal-among-interior, with targeted neutralisation as the no-interior
fallback** (candidate 2 + candidate 3 from the ticket, not candidate 1
alone):

- The donor candidates are the anchor's list run — the contiguous same-numId
  paragraphs, `mc:Fallback` twins excluded — **restricted to the anchor's own
  `w:ilvl`**. One numId spans every level of a multi-level list and each
  level has its own `w:ind`, so a donor from another level silently moves the
  new bullet to that level.
- If an interior exists at that level (a same-level member that is neither
  the run's first nor its last item), the donor is the **modal** `pPr` shape
  among those — not just "the immediately adjacent interior item", because
  nicole-1-tech's own interior bullets are not perfectly uniform (two
  distinct interior shapes in one list, three in another) and modal is the
  version of "prefer the middle" that is robust to that without extra logic.
- If no such interior exists (one- or two-item list, or a sub-bullet that is
  the only one at its level), the donor is the anchor's own `pPr`, with
  `w:spacing/@w:before` **set to an explicit `"0"`** whenever it carries a
  nonzero value: the new paragraph is always spliced in strictly AFTER an
  existing one, so it can never legitimately be first, regardless of list
  size. This is the fix for Nicole's named case and the measured cause on
  nicole-1-tech.
- Independently of which branch supplied the base shape: if the anchor WAS
  the list's true last item, the new paragraph inherits `w:spacing/@w:after`
  from that true last item (even when the base shape came from the interior
  and lacks it), **and** the anchor's own now-stale `w:spacing/@w:after` is
  set to `"0"` in place — the one deliberate exception to "never touch a
  paragraph that isn't the one being inserted". The original value is
  recorded structurally on the report item (`item.mutations[]`, with an
  `undo`), not only in prose, so a review UI can surface and reverse it.

**Neutralisation means SETTING ZERO, never deleting the attribute.** This is
the single most important line in this file. An absent `w:spacing/@w:before`
does not mean zero; it means inherit, and both staged documents carry
`w:before="200"` in `docDefaults/pPrDefault/pPr` while all seven spike
fixtures carry `w:after="120"` there. The first attempt at this ticket
deleted the attribute, which did not remove the owner's gap — it shrank it
from 240 twips to 200 and left it visible in the very file she was told to
check. See `zeroSpacingAttrIfNonzero` in `insert-engine.mjs`.

**Candidate 1 (purely positional) was rejected** as insufficient on its own:
it has no answer for the no-interior degenerate case, which is not rare on
these documents (3 of nicole's 8 lists, and both reporters hit it). Candidate
3 alone (anchor + neutralise) was rejected as the *only* mechanism because it
throws away the interior-modal information when one exists, and doesn't
generalise to the spacing-AFTER / symmetric side without the same
not-becoming-last / becoming-last split this fix already needed for the
before side.

## Degenerate cases (each has a test in `test-donor-selection.mjs`)

| case | decision |
|---|---|
| one-bullet list | clone the sole bullet; zero `before`; if it's about to stop being "last" (always true here), zero its own `after` too |
| two-bullet list, distinct edge formatting (Nicole's case) | clone the anchor edge; zero `before` always; inherit/zero `after` depending on whether THIS anchor is the one losing "last" status |
| uniform list | modal (or anchor, if ≤2 items) reduces to "the one shape everyone has" — no spurious edits, verified by comparing output `pPr` to the input shape unchanged |
| mixed outline levels | donor candidates are filtered to the anchor's own `w:ilvl`, so a sub-bullet's new sibling keeps its level and its indent |
| two insertions on one anchor | both bullets are inserted, in request order; the symmetric-case edit of the shared anchor is emitted and reported **once** |

## Symmetric case

Reproduced live on `friend-1` (see diagnosis above) and fixed; isolated unit
repro in `test-donor-selection.mjs`'s "symmetric (minimal repro)" block.
**Not reproduced** on `nicole-1-tech`, because every list rule B reaches
there refuses the direct-last-item insertion (`w:sectPr`) before the
symmetric case could ever fire — the retry always lands on a non-true-last
item.

## Known limits (deliberate, asserted so they cannot change silently)

- **No style-chain resolution in the engine.** Neutralisation fires only when
  the base shape carries its OWN nonzero value. A shape with no own value is
  left alone, because the new paragraph then inherits exactly what its
  siblings inherit — right whenever a list takes its spacing from the style
  chain. The residual case it does not cover is a list whose FIRST bullet
  carries an explicit nonzero value while its other bullets carry none;
  catching that needs the pStyle/basedOn/docDefaults chain, which this spike
  does not read. The *tests* resolve docDefaults (see below) so the
  distinction is measured rather than assumed.
- **The `mc:Fallback` twin still diverges.** When an insertion lands in a
  text box, the engine mirrors the new paragraph into the VML twin, but the
  twin is built from its own `pPr` without donor selection, and the
  symmetric-case edit fires on the `mc:Choice` copy only. So the two copies
  of one visible paragraph can disagree about `w:spacing/@w:after`.
  **Filtering `inFallback` out of the list run does NOT fix this** — it fixes
  the *inverse* problem (a Choice list being grouped *with* its twin, which
  inverted "is the anchor last" and made the symmetric fix do the opposite of
  its job). A twin fix needs a second, fallback-scoped sibling walk, which
  this does not provide; the twin is itself an `inFallback` paragraph, so the
  very filter that fixes the grouping excludes it from any run computed about
  it. Neither staged real document has a bullet list inside a text box, so
  this is unmeasured on real input. Asserted as a known limit in block H of
  `test-donor-selection.mjs`.

## Verification

- **`test-donor-selection.mjs`: 70 assertions, all passing.** The harness now
  carries a `word/styles.xml` whose `docDefaults` deliberately declare
  `w:before="200" w:after="120"`, and every spacing assertion resolves the
  **effective** value through it. Block E0 is a positive control on that
  resolver — without it, a resolver that always answered "0" would make the
  whole file vacuous, which is precisely the failure mode of the previous
  harness (`pkg = { files: {} }`, no styles.xml, `undefined` treated as "0").

  Red→green, reproduced with `git show <sha>:<path>` (never `git stash` — the
  stash stack is shared across worktrees):

  | engine | result |
  |---|---|
  | pre-ticket `7b807a9` | **25 of 70 fail** |
  | first attempt `cc7a68c` (REJECTED) | **28 of 70 fail** |
  | current | 70 pass |

  The three blocking findings each have a dedicated block: **E** (effective
  value through `docDefaults`), **F** (two insertions on one anchor →
  well-formed XML, `<w:r>` balance, anchor text survives, request order, one
  mutation record) and **G** (mixed outline levels). **H** covers the
  `inFallback` grouping fix and pins the twin limit above.
- `node ../0641e62-docx-insertion/run-spike.mjs` after the fix: unchanged
  totals (**16 applied / 1 refused** by design), 11/11 parts well formed,
  **0 child-order problems** (`run-schema-order.mjs` agrees) — the existing
  seven-fixture suite is unaffected.
- `verify-real-outputs.mjs` now prints and **gates on** the EFFECTIVE value,
  not the raw attribute. On the regenerated `nicole-1-tech` outputs all six
  inserted paragraphs carry their own `w:before="0"`, effective **0 twips**,
  and every preceding sibling's effective `after` is 0. Measured chain for
  the two inserted paragraphs in the 2-item lists — the exact position the
  owner reported:

  | engine | own attribute | effective |
  |---|---|---|
  | pre-ticket `7b807a9` | `w:before="240"` | **240** twips (12pt) — the reported gap |
  | first attempt `cc7a68c` | absent | **200** twips (10pt) — still a gap |
  | current | `w:before="0"` | **0** |

## Data handling

`docx-samples/` is gitignored and holds real resumes. Regenerated outputs go
to `docx-samples/real-validation/` only. Nothing in this directory prints
document text: `diagnose.mjs` and `verify-real-outputs.mjs` emit paragraph
indices, numeric spacing values and standard Word style ids; the only strings
echoed anywhere are the synthetic `ADDED-BY-TEST` markers the harness itself
generated.

## Lint

`pnpm -r lint` does **not** cover this directory. `pnpm-workspace.yaml` globs
only `apps/*` and `packages/*`, so `spikes/` is outside the workspace
entirely and Biome never sees it. "Lint clean" is therefore **vacuous** for
this diff rather than a passing result — the files are checked by
`node --check` and by running them, nothing more.
