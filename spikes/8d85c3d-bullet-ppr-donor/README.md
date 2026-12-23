# Ticket 8d85c3d — donor selection for inserted-bullet pPr

Fixes `spikes/0641e62-docx-insertion/insert-engine.mjs`'s `applyInsertions`/
`buildParagraph` (policy `"clone"` only). The anchor (where the new
paragraph is spliced) and the donor (whose `<w:pPr>` it clones) are now two
separate decisions — see `selectDonor`'s header comment there for why, and
`diagnose.mjs` / `verify-real-outputs.mjs` here for how this was measured
rather than assumed.

## Diagnosis (measured, before any code changed)

`diagnose.mjs` groups a document's own bullet lists (same rule as
`edit-plan.mjs`'s RULE B: maximal consecutive paragraphs sharing a `w:numId`)
and prints each item's `pPr` shape — spacing values, style, numId/ilvl,
`w:contextualSpacing`, `w:sectPr` — never any text.

- **`nicole-1-tech.docx`**: every one of its 8 bullet lists has FIRST
  carrying a unique `w:spacing/@w:before` (the title-to-bullets separator),
  LAST carrying a unique `w:spacing/@w:after` **and** `w:sectPr` (one
  section per job), and — where an interior exists — interior items share
  one uniform shape distinct from both edges. **Every single list's last
  item carries `w:sectPr`**, so the engine's existing sectPr refusal forces
  a retry one item earlier on every one of them. In a list with ≥3 items
  that retry lands on an interior item (no bug). In nicole's three 2-item
  lists it lands on the FIRST item — simultaneously "the retry target" and
  "the one true edge with the title-separator spacing" — which is exactly
  hypothesis **(A)**: the short-list degenerate case, arriving as the
  *common* case because this document sections every job.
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

- If the anchor's list has an interior (≥3 members), the donor is the
  **modal** `pPr` shape among the interior siblings — not just "the
  immediately adjacent interior item", because nicole-1-tech's own interior
  bullets are not perfectly uniform (one minor pPr variant in an otherwise-
  uniform list of three) and modal is the version of "prefer the middle"
  that is robust to that without needing extra logic.
- If no interior exists (one- or two-item list), the donor is the anchor's
  own `pPr`, with `w:spacing/@w:before` stripped whenever it carries a
  nonzero value: the new paragraph is always spliced in strictly AFTER an
  existing one, so it can never legitimately be first, regardless of list
  size. This is the fix for Nicole's named case and the measured cause on
  nicole-1-tech.
- Independently of which branch supplied the base shape: if the anchor WAS
  the list's true last item, the new paragraph inherits `w:spacing/@w:after`
  from that true last item (even when the base shape came from the interior
  and lacks it), **and** the anchor's own now-stale `w:spacing/@w:after` is
  stripped in place — the one deliberate exception to "never touch a
  paragraph that isn't the one being inserted". This is the symmetric-case
  fix, confirmed necessary by friend-1's measured shape and now visible in
  `friend-1.INSERTED-ruleB.docx` / `.COMBINED.docx`'s regenerated output
  (see `verify-real-outputs.mjs`).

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
| one-bullet list | clone the sole bullet; strip `before`; if it's about to stop being "last" (always true here), strip its own `after` too |
| two-bullet list, distinct edge formatting (Nicole's case) | clone the anchor edge; strip `before` always; inherit/strip `after` depending on whether THIS anchor is the one losing "last" status |
| uniform list | modal (or anchor, if ≤2 items) reduces to "the one shape everyone has" — no spurious edits, verified by comparing output `pPr` to the input shape unchanged |

## Symmetric case

Reproduced live on `friend-1` (see diagnosis above) and fixed; isolated unit
repro in `test-donor-selection.mjs`'s "symmetric (minimal repro)" block.
**Not reproduced** on `nicole-1-tech`, because every list there refuses the
direct-last-item insertion (`w:sectPr`) before the symmetric case could ever
fire — the retry always lands on a non-true-last item.

## Verification

- `test-donor-selection.mjs`: 33 assertions, run against the pre-fix engine
  (via `git stash` on `insert-engine.mjs`) to confirm 9 of them fail
  red-before/green-after, including the exact originally-reported bug and
  both symmetric-case assertions.
- `node ../0641e62-docx-insertion/run-spike.mjs` after the fix: unchanged
  totals (16 applied / 1 refused by design), zero schema-order problems,
  zero mismatches — the existing seven-fixture suite is unaffected.
- `verify-real-outputs.mjs`: spot-checks every `ADDED-BY-TEST` paragraph and
  its preceding sibling in the regenerated staged outputs.
