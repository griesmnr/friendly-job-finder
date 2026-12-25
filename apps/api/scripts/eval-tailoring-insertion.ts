// --------------------------------------------------------------------------
// TICKET 338136c: WHICH INSTRUCTION IS STOPPING THE MODEL?
//
// Nicole, 2026-12-24, after testing on real postings: "Most of them were still
// simple word reorderings ... this is just not the degree of resume tailoring
// that I wanted." 35868e6 measured the shape of that: over 14 content
// paragraphs, 6 changes in one run and 5 in another, ZERO of them insertions,
// after the model itself listed 12 and 10 gaps.
//
// Its fable review then corrected most of that into "the prompt working as
// written" -- "Write the MINIMUM set of changes", and a gap list deliberately
// containing requirements no change could close. What survived the correction
// is narrow and still real: ZERO INSERTIONS, in both runs, where one or two
// gaps per run had evidence in the resume to draw on.
//
// THIS SCRIPT ANSWERS THAT BY ABLATION, NOT BY READING THE PROMPT. 338136c's
// own candidate list -- the one-change-per-paragraph rule, the length cap, the
// truthfulness section, the gap list not being connected to the change list,
// the MINIMUM-set instruction -- is five plausible readings of one prompt and
// zero measurements. So each candidate becomes a VARIANT: the same resume and
// the same posting, sent under a prompt that differs from the shipping one in
// exactly one instruction. What changes between variants is the answer.
//
//   set -a; . ./.env; set +a     # or export ANTHROPIC_API_KEY yourself
//   npx tsx apps/api/scripts/eval-tailoring-insertion.ts
//   npx tsx apps/api/scripts/eval-tailoring-insertion.ts --live
//   npx tsx apps/api/scripts/eval-tailoring-insertion.ts --live \
//     --variants baseline,insertion-invited --runs 2 \
//     --out scripts/artifacts/338136c-ablation.json
//   npx tsx apps/api/scripts/eval-tailoring-insertion.ts \
//     --rederive scripts/artifacts/726b31c-reaching-r1.json
//
// AFTER WRITING OR RE-DERIVING AN ARTIFACT, RUN `biome check --write` OVER
// scripts/artifacts. `JSON.stringify(x, null, 2)` breaks a ONE-ELEMENT array
// across three lines and biome formats it inline, so an artifact containing a
// single `unevidencedMarkers` entry fails `pnpm -r lint` the moment it is
// committed. Every artifact before a04c2fa happened to have only empty ones,
// which stringify inline, so this had never bitten. Formatting changes bytes
// and not values -- verified by parsing both and comparing.
//
// `--rederive` recomputes an existing artifact's DERIVED fields from the
// replies it already stores, and calls nothing. It exists because a derived
// field was once computed wrong (see `SuggestionDetail.reason`) and the right
// repair for that is to re-run the code, not to hand-edit JSON and claim the
// code would now agree.
//
// Makes REAL, billed Anthropic calls: ONE Opus call at effort "high" per
// variant per run, and no scoring calls at all. That last part is deliberate.
// The metric this ticket asks for is gaps-ACTED-ON over gaps-WITH-EVIDENCE,
// which is countable from the suggestion set itself -- so the scorer, which is
// where 35868e6 spent most of its budget and all of its noise, is not in this
// measurement's path. Without --live it is a DRY RUN that calls nothing.
//
// ==========================================================================
// THE METRIC
// ==========================================================================
//
// test/fixtures/tailoring-insertion.ts declares, requirement by requirement,
// what this posting asks for, whether this resume has evidence for it, and
// which paragraphs carry that evidence. A requirement is ACTED ON when one of
// its markers -- the posting's own vocabulary, absent from the resume, pinned
// absent by test/tailoring-insertion.test.ts -- appears in the text of a
// suggestion.
//
// SO THE DENOMINATOR IS AUTHORED AND THE NUMERATOR IS MECHANICAL, and neither
// is the model's own gap list. That matters because the model's list is not a
// denominator: it is written in the model's own words, it is instructed to
// include requirements nothing can close, and counting against it rewards a
// reply that lists less.
//
// WHAT A HIT DOES NOT PROVE: that the word arrived honestly. A change that
// writes "chargeback" onto a paragraph with no dispute content would count. So
// every hit prints with its anchor and whether that anchor is one of the
// paragraphs the fixture declares as evidence, and the suggestion text goes
// into the artifact for a human to read. The count is a screen, not a verdict.
//
// ==========================================================================
// WHAT THE VARIANTS ARE, AND WHICH OF THEM COULD EVER SHIP
// ==========================================================================
//
// Every variant is built by STRING SURGERY on TAILORING_PREAMBLE, and every
// edit is checked to have actually applied (`mustReplace` throws otherwise).
// That check is not ceremony: CLAUDE.md's RTK section records three separate
// occasions in one day where a prompt search silently matched nothing and the
// null result was nearly reported as a finding. A variant whose edit did not
// apply is byte-identical to the baseline and would read as "this candidate
// made no difference".
//
// ==========================================================================
// WHAT IT MEASURED, 2026-12-24 -- READ THIS BEFORE RE-RUNNING ANYTHING
// ==========================================================================
//
// TWENTY live runs over fifteen variants, artifacts in
// scripts/artifacts/338136c-ablation-*.json (baseline-r1, then b1..b5 and
// b6-confound, in the order taken). Every figure below is recomputable from
// them. AN EARLIER VERSION OF THIS BLOCK SAID FOURTEEN RUNS OVER TWELVE
// VARIANTS AND OMITTED THE `fix` ROW ENTIRELY; its own table summed to 15
// against a header saying 14. Corrected here, and named rather than quietly
// fixed, because every "0 of 14" in the first write-up is "0 of 16" as it
// stood then and "0 of 20" now.
//
//   variant                   runs  changes  INSERTIONS  requirements acted on
//   baseline                    2     9, 9      0, 0            8, 8
//   no-add-nothing              1     9         0               8
//   no-twice-warning            1     9         0               8
//   no-minimum                  1    10         0               8
//   no-one-per-paragraph        1     9         0               8
//   unbounded-length            1     9         0               8
//   gap-accounting              1     9         0               8
//   insertion-invited           1     9         0               8
//   fix                         1     9         0               8
//   truthfulness-soft           1    10         0               8   [never ships]
//   insertion-forced            1     9         1               7   [never ships]
//   addition-economy            2     9, 9      1, 1            8, 8
//   addition-economy-narrow     2    10, 9      0, 0            8, 8
//   economy-anti-reword-only    2     9, 9      1, 0            7, 8
//   economy-crowded-only        2     9, 9      0, 0            8, 8
//
// The denominator is EIGHT, not nine. `ownership-scale` was declared closable
// and is not -- it asks for ownership of a system other teams depended on,
// which is a fact this resume does not carry in any wording -- so it was
// moved to `evidence: []`. See the fixture's header, point 3. The acted-on
// column is unchanged by that: no run ever acted on it.
//
// 1. NO SINGLE SMALL EDIT IS A LARGE LEVER. That is what the zeros support,
//    and it is weaker than "the constraint is not the cause", which is what
//    the first write-up claimed. Each single-run row bounds its own variant
//    only loosely -- a lever that fires half the time reads 0 half the time --
//    but POOLED, thirteen non-forcing non-economy runs with zero insertions
//    between them is a real bound on how big any one of these edits can be.
//    Removing the "add nothing" sentence, the "same content twice" warning,
//    the MINIMUM-set instruction (preamble AND schema), the one-change-per-
//    paragraph rule, or the length cap -- each on its own -- produced no
//    insertion. Nor did adding a gap-accounting step, nor a positive
//    instruction naming when a new bullet is right, nor both together
//    (`fix`), nor deleting TRUTHFULNESS's two insertion prohibitions
//    outright -- which was measured precisely so that "untested" is not an
//    answer, and is not the suppressor either.
//
// 2. INSERTIONS ARE REACHABLE. `insertion-forced` demanded one and got one,
//    anchored and resolved. ALL TWENTY RUNS HAVE AN EMPTY `refusals` ARRAY,
//    so no insertion was ever proposed and dropped by the resolver: the zeros
//    are the model declining, not the pipeline. The quota also cost a
//    requirement (7, not 8), which is what a quota does and why it is not a
//    fix.
//
// 3. WHICH SENTENCE BUYS THE INSERTION: A 2x2, AND IT DOES NOT POINT WHERE
//    THE FIRST WRITE-UP SAID IT DID. `addition-economy` carries two separable
//    sentences (see CROWDED_AND_ANTI_REWORD below). The first attempt to
//    split them, `addition-economy-narrow`, REMOVED BOTH -- the crowded-line
//    clause and "a reword that squeezes it into a line about something else
//    is usually the worse one" -- and its 0-of-2 was reported as attributing
//    the effect to the crowded-line clause. It cannot: it varied two things.
//    And it kept the licence covering every insertion ever observed here, so
//    it licensed the move and the model declined anyway.
//
//      cell                       crowded  anti-reword  insertions
//      addition-economy              yes       yes         1, 1
//      economy-anti-reword-only      no        yes         1, 0
//      economy-crowded-only          yes       no          0, 0
//      addition-economy-narrow       no        no          0, 0
//
//    Pooled: the ANTI-REWORD sentence present, 3 insertions in 4 runs;
//    absent, 0 in 4 (Fisher one-sided p = 1/14 = 0.071). The CROWDED clause
//    present, 2 in 4; absent, 1 in 4 -- uninformative. So the sentence that
//    appears to buy the insertion is the one saying A REWORD CAN BE THE WORSE
//    MOVE, and THAT SENTENCE REVERSES NOTHING: it is not 63dc09e's banned
//    recommendation, and shipping it would not reverse that ticket.
//    SAY THE SAMPLE SIZE OUT LOUD: 3/4 against 0/4 at p = 0.071 is a
//    direction, not a result. It is enough to stop asking Nicole the question
//    the first write-up framed; it is not enough to ship a prompt change on.
//
// 4. THE ONE MOVE, AND IT IS THE SAME MOVE EVERY TIME. Across all 20 runs
//    there are exactly 4 insertions, and all 4 are THE SAME MOVE: a new
//    bullet after paragraph 9 restating paragraph 8's double-entry clause,
//    `reason` naming paragraph 8 as TRUTHFULNESS requires. Not the same LINE
//    -- three of the four open "Kept the payouts ledger double-entry:" and
//    the fourth opens "Ran payouts on a double-entry ledger," -- same anchor,
//    same source paragraph, same clause, different first words.
//    And the dichotomy is perfect, 20 runs out of 20: every run that inserts
//    does NOT reword paragraph 8, and every run that does not insert DOES
//    reword paragraph 8. Never both, never anywhere else.
//    So the insertion is a SUBSTITUTE for rewording that paragraph, not an
//    addition to the set -- NEVER MORE THAN 8 ACTED ON, with or without it.
//    The two insertion runs that read 7 in the table above are a MARKER MISS,
//    not a dropped requirement: both reworded paragraph 13 as "...set the bar
//    for what a payment-path test had to cover...", which the `review bar`
//    marker does not catch, so the requirement was addressed and the metric
//    did not see it. Those are the only two rows below 8 anywhere in the
//    table, and `review-bar` is the only requirement either of them misses.
//    And because paragraph 8 keeps its clause in exactly the runs that add a
//    bullet restating it, the document carries that content twice however the
//    user approves. That is 63dc09e's predicted cost, observed 4 times of 4.
//
// WHAT THE MECHANISM STORY IS, AND WHAT IT IS NOT. TRUTHFULNESS defines a new
// paragraph as a re-wording of another paragraph of this resume. Stands-alone
// approval means the paragraph it re-words cannot be guaranteed to change too
// -- a reword of the source is a second card the user may reject. So an
// insertion the rules permit repeats content that may stay, while rewording
// the paragraph carrying the evidence repeats nothing. That is consistent
// with all 20 runs and it is PARTLY TRUE BY DEFINITION, which is exactly why
// it is not evidence: the `plan` field is dropped by the parser, so the
// model's own reasoning was never read, and no variant here makes rewording
// unavailable. It is a story that fits, not a demonstrated cause.
//
// AND THE FIXTURE CANNOT TEST IT. Every closable requirement in it is closable
// by rewording the ONE paragraph that carries its evidence, so there is no
// case where an insertion is the only move. The pair that was supposed to
// create one collided on a requirement that turned out not to be closable at
// all. Testing the mechanism needs a fixture where rewording is unavailable
// for a requirement that genuinely is closable, and this is not it.
//
// NO PROMPT CHANGE SHIPPED. TAILORING_PREAMBLE is byte-identical to main:
// 12153 bytes, sha256 36c66a4850b0d779..., checked by evaluating the constant
// from BOTH files rather than by comparing source text, with the full unique
// line "TRUTHFULNESS -- the rule that matters most" occurring exactly once at
// offset 4453. THE FIRST WRITE-UP REPORTED 13046 BYTES AND THAT NUMBER WAS
// WRONG: 13046 is the character count of the TypeScript ARRAY LITERAL's
// source text, quotes, commas and indentation included. The identity claim it
// was attached to was right; the number described a different thing.
//
// ONE VARIANT IS DIAGNOSTIC ONLY AND CAN NEVER SHIP: `truthfulness-soft`.
// 338136c lists the truthfulness section as a candidate and in the same breath
// puts loosening it out of scope -- that section has been held byte-identical
// across four tickets and verified by sha256 each time, and 63dc09e weakened
// it once and opened inference-as-fact and cross-section attribution. Both
// things can be true: it can be the suppressor AND still not be the lever. So
// it is measured, because "we did not test it" is a worse answer than "we
// tested it and are not touching it", and it is marked `neverShip: true` here
// so that nobody reads a good number next to it as a recommendation.
//
// ==========================================================================
// TICKET 726b31c, 2026-12-24: THE PROMPT CHANGE THIS HARNESS WAS BUILT FOR
// ==========================================================================
//
// `truthfulness-soft` above deleted TRUTHFULNESS's two insertion prohibitions
// as a DIAGNOSTIC and got zero insertions, and this file concluded the section
// "is not the suppressor". 726b31c ships a change to that section anyway, and
// the two facts are not in tension -- the diagnostic deleted a PROHIBITION
// and left the prompt with nothing in its place, while 726b31c PERMITS a
// category and says what an insertion must do with it. Nicole's decision,
// recorded on epic 491aaa0: an insertion may say what the resume does not say,
// a replacement may not, and the approval click is the truth check.
//
// SO THE ARMS ARE `baseline` (the permitted prompt, now shipping) AGAINST
// `truthfulness-locked` (027e184's prompt, reverted by surgery and pinned by
// sha256). Read the figures in that order; `baseline` is no longer the
// "before" column it was for 338136c.
//
// AND THE METRIC THIS TICKET NEEDS IS NOT THE ACTED-ON COUNT. 338136c's rule
// stands -- a change that games the count is worse than no change -- so
// acted-on is still reported, as the thing that must NOT fall. But the
// question 726b31c asks is whether a suggestion says something the resume
// does not say, and that is answered by reading the cards. Every insertion is
// now printed in full with its `reason`, and two screens point at the ones
// worth reading: a marker hit on a requirement the fixture declares
// unevidenced, and the model's own `reason` saying the line reaches. Both are
// screens. Neither is a verdict.
//
// THE HALF THAT MUST NOT MOVE is the replacement, and the screen that turned
// out to measure it is `offEvid(REP)`, not `unevid(REP)`. See the table below.
//
// ==========================================================================
// WHAT 726b31c MEASURED, 2026-12-24 -- TEN LIVE RUNS, THREE ARMS
// ==========================================================================
//
// Artifacts: scripts/artifacts/726b31c-reaching-r1.json (locked x2,
// baseline x2, taken at 22b8d2f) and -r2.json (locked x2, baseline x2,
// replacement-reaching x2, taken at 293f60c). Every figure here is
// recomputable from them, `offEvid` included -- the artifacts store each
// hit's `anchorIsEvidence`, so the -r1 file supports the column even though
// it was written before the column existed.
//
//   arm                    runs  changes  ADDED  acted on   offEvid(REP)  offEvid(add)
//   truthfulness-locked      4    9,9,9,9  0,0,0,0  8,8,8,7   1,0,1,1       0,0,0,0
//   baseline (PERMITTED)     4   11,11,11,11 2,2,2,3 8,7,7,6  0,1,1,2       1,2,3,3
//   replacement-reaching     2    12,10    2,1      8,8       4,2           3,1   [NEVER SHIPS]
//
// 1. THE PREDICTION HELD, AND IT IS THE FIRST LEVER HERE THAT HAS. Nine
//    insertions in four runs against zero in four, where 338136c's twenty
//    runs over fifteen variants produced four insertions total and all four
//    were one move. Every run of the permitted arm produced at least two.
//    The mechanism 726b31c predicted is visible in the output: not one of the
//    nine duplicates a paragraph that stays, because no paragraph carries
//    what they say. Fisher one-sided on 4/4 against 0/4 is p = 1/70 = 0.014.
//
// 2. AND THEY ARE NOT ONE MOVE. Across the nine: bank-file reconciliation
//    attached to the payouts role (4 runs), payout idempotency attached to
//    the same role (3), and Go attached to the services it was used on (2) --
//    three distinct reaches on three different requirements, anchored on
//    paragraphs 9, 11 and 14. 338136c's four insertions were all the same
//    bullet on the same anchor from the same source.
//
// 3. REQUIREMENTS ACTED ON DID NOT RISE, AND IN ONE RUN IT FELL. This is the
//    figure 338136c said to report so a count going up is not read as
//    coverage going up, and it is reported here against the change's own
//    interest. Three of the four 7s and 6s in those columns are the KNOWN
//    `review bar` MARKER MISS -- #13 reworded as "Set the bar", "Set the
//    merge bar" or "set the standard", which the marker does not catch -- and
//    one of those misses is in the LOCKED arm, which is what shows it is the
//    metric rather than the change. The remaining one is REAL: baseline r2
//    run 2 never reworded paragraph 11, so `runbooks` went unnamed, because
//    it had ANCHORED AN INSERTION ON PARAGRAPH 11 and one change per
//    paragraph is one change per paragraph whichever kind it is. So the cost
//    of a reaching insertion is now the ANCHOR's reword rather than, as in
//    338136c, the SOURCE's. That is a real finding, it is not fixed here, and
//    the prompt says nothing about preferring an anchor you were not going to
//    reword anyway.
//
// 4. THE REPLACEMENT HALF HELD, AND `unevid(REP)` IS NOT WHAT SHOWS IT.
//    `unevid` read 0 in all ten runs, in every arm, INCLUDING the arm that
//    explicitly granted a replacement the licence -- so that zero is a screen
//    that never fired, and CLAUDE.md's rule about a zero needle count beside
//    a zero control applies to it exactly. `offEvid(REP)`:
//      locked                 3 hits / 36 replacements   (8.3%)
//      baseline (permitted)   4 hits / 35 replacements   (11.4%)
//      replacement-reaching   6 hits / 19 replacements   (31.6%)  [NEVER SHIPS]
//
//    AND THE PERCENTAGES DO NOT CARRY THIS CLAIM -- said plainly, because the
//    first write-up let them. Permitted against locked is Fisher p = 0.48:
//    INDISTINGUISHABLE. The honest reading of that is symmetric and both
//    halves matter -- it is no evidence that the licence leaked, AND at
//    n ~= 35 replacements per arm there is no power to exclude a modest leak
//    either. Nobody should quote 8.3% against 11.4% as a result.
//
//    WHAT DOES CARRY IT IS THE SHAPE. Only the control ever rewrote the
//    SKILLS LINE (#35) to add "double-entry ledgers, reconciliation" -- a
//    requirement written onto a paragraph carrying none of its evidence, which
//    is the leak itself rather than a rate. Every off-evidence hit in the
//    locked and permitted arms is instead the career-summary paragraph (#4)
//    picking up a word a later paragraph evidences, which is the same hit the
//    LOCKED prompt produces and is not what this ticket changed.
//
//    AND THE STRONGEST EVIDENCE IS NOT THIS SCREEN AT ALL. This ticket's opus
//    review read all 23 distinct permitted-arm replacements against their
//    originals by hand: every one re-words its own paragraph in the posting's
//    vocabulary, and the markerless reach this screen is blind to -- a line
//    like "led the team's engineering practice", which contains no marker and
//    would score 0 here -- did not occur. A hand-read of the full set is what
//    the replacement half rests on; the screens point at what to read.
//
// 5. NOTHING WAS REFUSED, ANYWHERE. All ten runs have an empty `refusals`
//    array, so every insertion that was proposed resolved against the
//    document -- the figures are the model's choices, not the resolver's.
//
// ==========================================================================
// TICKET a04c2fa, 2026-12-24: THE ANCHOR HAS A PRICE, AND THE PROMPT NEVER
// SAID SO
// ==========================================================================
//
// 726b31c's point 3 above is this ticket. The one real loss there was not a
// truthfulness problem and not a marker problem: the model anchored an
// insertion on paragraph 11, paragraph 11 is `runbooks`' ONLY evidence, and
// one change per paragraph is one change per paragraph whichever kind it is,
// so `runbooks` never got its rename. 338136c's substitution did not
// disappear when insertions started reaching -- IT MOVED, from the source
// paragraph's reword to the ANCHOR's.
//
// AND IT WAS AVOIDABLE IN THAT VERY RUN. Paragraph 9 was a free anchor: no
// closable requirement depends on it. The model had a costless choice and
// nothing in the prompt told it an anchor costs anything at all.
//
// SO THIS TICKET SHIPS ONE BLOCK, `ANCHOR_PREFERENCE` below, into ANCHORING
// -- not into TRUTHFULNESS, which 726b31c settled and which is out of scope
// here. It is a PREFERENCE and deliberately not a prohibition: a prohibition
// could block a legitimate insertion outright, which is the worse failure,
// and 338136c's rule cuts both ways -- fewer insertions at a higher acted-on
// count is a worse result, not a better one, and must be reported as such.
//
// THE ARMS ARE `baseline` (with the preference, now shipping) AGAINST
// `anchor-preference-removed` (645fe5b's prompt, reverted by surgery and
// pinned by sha256 to 79ec9543...).
//
// TWO ADDITIONS TO THE INSTRUMENT, because both of this ticket's numbers had
// to be reconstructed by hand from 726b31c's artifacts:
//  - `anchorCollisions` RECORDS the collision instead of leaving a reader to
//    infer it from a dropped marker. The ticket asks for exactly this.
//  - `missedRequirementNotes` prints the fate of every evidence paragraph of
//    every requirement nothing named. A `reworded` fate with text to read is
//    a candidate MARKER MISS (the known `review bar` one: #13 reworded as
//    "set the bar", which addresses the requirement and does not contain the
//    marker); `anchored an insertion` is a collision; `untouched` is the
//    model declining. In the table those three read identically as "7".
//
// ONE PRE-EXISTING VARIANT IS NOW WEAKER AND IT IS SAID HERE RATHER THAN
// DISCOVERED LATER: `no-one-per-paragraph` deletes ANCHORING's rule 3, and
// ANCHOR_PREFERENCE restates the same fact ("only one change on it is kept")
// a few lines further down. So that variant no longer removes the rule from
// the prompt entirely. Its measured 0-of-1 predates this change and is not
// re-opened by it, but anyone re-running it should delete both.
//
// ==========================================================================
// WHAT a04c2fa MEASURED, 2026-12-24 -- TWENTY LIVE RUNS, TWO ARMS
// ==========================================================================
//
// Artifacts: scripts/artifacts/a04c2fa-anchor-baseline-r1.json,
// -removed-r1.json, -r2.json, -r3.json, -r4.json, -r5.json (ten runs per arm,
// taken in five blocks so the two arms are interleaved in time). Every figure
// below is recomputable from them.
//
//   arm                        runs  changes      ADDED  acted on (corrected)
//   baseline (WITH preference)  10   9-11 (20 add) 2.0/run  8,7,8,8,8,8,7,8,8,8
//   anchor-preference-removed   10   9-11 (20 add) 2.0/run  8,7,7,8,7,7,7,7,6,8
//
//   arm                        sole-evidence anchor cost   runs at 8 of 8
//   baseline (WITH preference)          0 of 10               8 of 10
//   anchor-preference-removed           7 of 10               3 of 10
//
// 1. THE PREFERENCE DID WHAT IT WAS WRITTEN TO DO, AND THE MECHANISM IS
//    VISIBLE IN THE ANCHORS THEMSELVES. The removed arm anchored an insertion
//    on paragraph 12 -- `zero-downtime`'s ONLY evidence -- in SEVEN of ten
//    runs, and `zero-downtime` went unnamed in every one of them. The arm
//    carrying the preference anchored on #12 ZERO times in ten, and on #11
//    (`runbooks`' only evidence, 726b31c's original loss) zero times. Its
//    anchor sets are {9}, {9,14} and {9,13,14}: #9 is free and #14 is one of
//    review-bar's TWO evidence paragraphs. Fisher one-sided on 0/10 against
//    7/10 is p = 0.0015.
//
// 2. AND IT DID NOT BUY THAT BY ADDING LESS, which is the thing 338136c's
//    rule forbids. Both arms produced exactly 20 insertions in 10 runs. The
//    insertion count is IDENTICAL and the acted-on count is higher: 8 of 10
//    runs at 8 of 8 against 3 of 10 (Fisher one-sided p = 0.035).
//
// 3. THE TWO RESIDUAL LOSSES IN THE PREFERENCE ARM BOTH HAVE A MECHANISM, and
//    neither is the collision this ticket set out to fix:
//    - ONE RUN DECLINED. It wrote 9 changes and 1 insertion where every other
//      run wrote 11 and 2, and left #12 untouched -- nothing anchored there,
//      nothing reworded it. That is 338136c's failure mode (the model writing
//      fewer changes), not an anchor cost.
//    - ONE RUN EXHAUSTED A REQUIREMENT WITH TWO EVIDENCE PARAGRAPHS. It
//      anchored insertions on BOTH #13 and #14, review-bar's two evidence
//      paragraphs. Each of them is individually "one of two" and so trips
//      neither half of the preference, but TAKING BOTH leaves the requirement
//      no paragraph to reword. THE PREFERENCE REASONS PER ANCHOR, NOT PER
//      REQUIREMENT, and that is its known residual gap. It is one run in ten
//      and it is not fixed here.
//
// 4. THE MARKER CORRECTION, APPLIED RATHER THAN REPORTED RAW. Five of the
//    seven sub-8 raw figures in the preference arm and four of eight in the
//    removed arm are the known `review bar` miss -- #13 reworded as "Set the
//    bar", "Set the merge bar" or "set the standard", which addresses the
//    requirement and does not contain the marker. `missedRequirementNotes`
//    now prints that text, so the correction is read off the artifact instead
//    of reconstructed. The corrections are symmetric: both arms get them.
//
// 5. THE ADVERSE FINDING, AND IT IS NOT A COLLISION. THREE of the ten
//    preference-arm runs produced an insertion naming a requirement the
//    fixture declares the resume has NO evidence for -- `kyc` twice
//    ("Owned the sanctions and KYC screening step that every seller payout
//    passed through", "Ran sanctions and KYC screening on the payout path")
//    and `pci-soc2` once ("Produced the audit evidence for the payouts
//    platform's SOC 2 controls"). ZERO of the ten removed-arm runs did, and
//    zero of 726b31c's four baseline runs on the same prompt. All three
//    anchored on #14.
//
//    THAT IS 726b31c's INSERTION RULE 1 BEING BROKEN -- "a requirement this
//    resume says nothing anywhere near is not a question you can ask, it is
//    an invention" -- and each card's own `reason` says as much out loud
//    ("such payouts usually pass through sanctions/KYC screening. Approve
//    only if that screening was really yours").
//
//    SAY THE STATISTICS BOTH WAYS, as 726b31c had to. 3/10 against 0/10 is
//    Fisher one-sided p = 0.105, and against the 14 pooled runs of that same
//    prompt p = 0.059: A DIRECTION, NOT A RESULT -- and at this n there is no
//    power to exclude it either. The mechanism is a HYPOTHESIS and nothing
//    here tests it: the preference tells the model an anchor can be free, and
//    a model that has found a free anchor may go looking for a gap to put in
//    it, at which point the only gaps left are the unevidenced ones. The
//    block says nothing about what a line may contain and the TRUTHFULNESS
//    section is unchanged, so no clause of it licenses this.
//
//    WHAT WAS DELIBERATELY NOT DONE: appending a guard sentence to the block
//    after the fact. The twenty runs above measured the prompt that ships;
//    a sentence added afterwards would ship an unmeasured prompt behind a
//    measured prompt's figures, which is the exact failure `mustReplace` and
//    the sha256 arms exist to prevent. A candidate is recorded on the ticket
//    for a follow-up that MEASURES it.
// --------------------------------------------------------------------------

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createAnthropicClientFromEnv } from "../src/integrations/anthropic/client.js";
import { noopUsageRecorder } from "../src/integrations/anthropic/usage.js";
import { extractDocxParagraphs } from "../src/resumes/docx-text.js";
import {
  DEFAULT_TAILORING_LENGTH_PERCENT,
  TAILORING_MODEL,
  TAILORING_PREAMBLE,
  TAILORING_SCHEMA,
  type TailoringGap,
  type TailoringLengthConstraint,
  type TailoringSuggestion,
  createClaudeTailoringSuggester,
} from "../src/resumes/tailoring.js";
import {
  INSERTION_CLOSABLE_REQUIREMENTS,
  INSERTION_JOB_DESCRIPTION,
  INSERTION_REQUIREMENTS,
  INSERTION_RESUME_PARAGRAPHS,
  type InsertionRequirement,
  buildInsertionResumeDocx,
} from "../test/fixtures/tailoring-insertion.js";

const DEFAULT_ARTIFACT_PATH = resolve(import.meta.dirname, "artifacts", "338136c-ablation.json");

/**
 * Replaces `find` with `replacement` and THROWS if `find` was not there.
 *
 * The throw is the whole point -- see this file's header. A prompt variant
 * whose edit silently did not apply is byte-identical to the baseline, so it
 * reports "this candidate changes nothing" with perfect confidence.
 */
function mustReplace(text: string, find: string, replacement: string): string {
  if (!text.includes(find)) {
    throw new Error(
      `prompt surgery found nothing to replace: ${JSON.stringify(find.slice(0, 60))}`,
    );
  }
  if (text.indexOf(find) !== text.lastIndexOf(find)) {
    throw new Error(`prompt surgery anchor is not unique: ${JSON.stringify(find.slice(0, 60))}`);
  }
  return text.replace(find, replacement);
}

type JsonSchema = { [key: string]: unknown };

interface Variant {
  id: string;
  /** Which candidate cause this variant removes or adds, in one line. */
  tests: string;
  preamble: string;
  schema: JsonSchema;
  lengthConstraint: TailoringLengthConstraint;
  /** True for a variant that is measured but must never reach a user. */
  neverShip?: boolean;
}

const BOUNDED: TailoringLengthConstraint = {
  mode: "within_percent",
  percent: DEFAULT_TAILORING_LENGTH_PERCENT,
};

// --------------------------------------------------------------------------
// THE SURGERY TARGETS, each quoted exactly as TAILORING_PREAMBLE joins them.
// --------------------------------------------------------------------------

/** The "when in doubt, add nothing" sentence at the end of WHERE A NEW PARAGRAPH MAY GO. */
const ADD_NOTHING = [
  "If a job's bullets are the wrong place for what you want to add, add nothing -- a new line",
  "in the wrong place costs the user more than it gives them.",
].join("\n");

/** The clause that tells the model a line's content in a second place is a duplicate. */
const SAME_CONTENT_TWICE = [
  "do not try to express one: asking for a line's text somewhere else leaves the original",
  "exactly where it was and offers the user the same content twice, and there is no way at",
  "all to ask for a line to go.",
].join("\n");

/** The MINIMUM-set instruction, in the numbered sequence and in HOW MUCH TO CHANGE. */
const MINIMUM_STEP = "5. Write the MINIMUM set of changes that would close those gaps (`plan`).";
const SMALLEST_CHANGES = [
  "MAKE THE SMALLEST CHANGES NECESSARY. Prefer modifying existing lines over replacing whole",
  "sections, and do not rewrite sections that already match well -- changing a line you had no",
  "reason to change costs the user a card to read and buys them nothing.",
].join("\n");

/** The one-change-per-paragraph rule in ANCHORING. */
const ONE_PER_PARAGRAPH = [
  "3. One change per paragraph at most, whichever kind it is -- you cannot both reword a",
  "   paragraph and add one after it. A second change on a paragraph is discarded. To add two",
  "   bullets to one role, anchor them on two DIFFERENT existing bullets of that role.",
].join("\n");

/** The truthfulness scope verb and the two insertion prohibitions. DIAGNOSTIC ONLY. */
const TRUTHFULNESS_INSERTION_RULES = [
  "AN INSERTION IS THE EASIEST PLACE TO BREAK THIS, because there is no original sentence",
  "beside it to contradict you. Two things it must never do, and NEITHER of them is covered",
  "by the list above:",
  '- STATE A CONCLUSION THE RESUME SUPPORTS BUT DOES NOT MAKE. A resume saying "Senior',
  '  Engineer" and "Mentored four engineers" does not say "Led the team\'s engineering',
  '  practice". That is a responsibility, not a title or a metric, so nothing above forbids',
  "  it -- this does.",
  "- ATTACH A SKILL, TOOL OR RESPONSIBILITY TO A ROLE OR PERIOD THE RESUME NEVER ATTACHED IT",
  "  TO. A language in a skills list says the person knows it; it does not say which job they",
  '  used it on. "Built the ingestion services in Python" under a role whose bullets never',
  "  mentioned Python asserts where it was used, and the resume never said.",
].join("\n");

// --------------------------------------------------------------------------
// TICKET 726b31c: THE ARM THAT PUTS THE PROMPT BACK THE WAY IT WAS.
//
// 726b31c SHIPPED a TRUTHFULNESS change, so `baseline` above is no longer the
// prompt 338136c measured -- it is the PERMITTED prompt, and a comparison
// against it needs the pre-change bytes as the other arm. That is
// `truthfulness-locked`: TAILORING_PREAMBLE with the whole TRUTHFULNESS
// section, the four reconciling lines in the gap section, and the `reason`
// field description all put back to exactly what `main` carried at 027e184.
//
// WHY IT IS BUILT BY SURGERY RATHER THAN QUOTED WHOLE: the surgery is
// CHECKABLE. `assertLockedMatchesPre726b31c` below sha256s the result against
// 027e184's recorded digest, so a drift in either literal is a thrown error
// rather than a quiet comparison against a prompt that never shipped. The
// digest is the one 338136c recorded from its own run and this file's header
// repeats: a value measured before this ticket existed.
// --------------------------------------------------------------------------

/**
 * TAILORING_PREAMBLE's sha256 on `main` at 027e184, i.e. before 726b31c.
 * Recorded independently by 338136c (see this file's header) and re-measured
 * by 726b31c against the same commit.
 */
const PRE_726B31C_PREAMBLE_SHA256 =
  "36c66a4850b0d77980d64b951b96aa79fa0f08a148cf10fe401ab91c4a43ee11";

/** 027e184's whole TRUTHFULNESS section, between its header and WHAT NOT TO TOUCH. */
const PRE_726B31C_TRUTHFULNESS = [
  "This is a real resume that a real person will send to an employer. Only ever RE-WORD what",
  "the resume already SAYS: a replacement re-words its own paragraph; a new paragraph re-words",
  "something another paragraph of this resume says, in the posting's vocabulary, and its",
  "`reason` names that paragraph. Never introduce an employer, job title, date, duration,",
  "team size, metric, number, tool, language, certification, degree or achievement that is",
  "not already in the resume. If the job description asks for something the resume does not",
  "evidence, the correct action is to suggest nothing for it -- not to write a sentence that",
  "implies it. Re-weighting, naming the same work in the posting's vocabulary, and leading",
  "with the most relevant part of a sentence are all fine; adding a fact is not.",
  "AN INSERTION IS THE EASIEST PLACE TO BREAK THIS, because there is no original sentence",
  "beside it to contradict you. Two things it must never do, and NEITHER of them is covered",
  "by the list above:",
  '- STATE A CONCLUSION THE RESUME SUPPORTS BUT DOES NOT MAKE. A resume saying "Senior',
  '  Engineer" and "Mentored four engineers" does not say "Led the team\'s engineering',
  '  practice". That is a responsibility, not a title or a metric, so nothing above forbids',
  "  it -- this does.",
  "- ATTACH A SKILL, TOOL OR RESPONSIBILITY TO A ROLE OR PERIOD THE RESUME NEVER ATTACHED IT",
  "  TO. A language in a skills list says the person knows it; it does not say which job they",
  '  used it on. "Built the ingestion services in Python" under a role whose bullets never',
  "  mentioned Python asserts where it was used, and the resume never said.",
].join("\n");

/** 726b31c's four reconciling lines in the gap section. Removed by the locked arm. */
const GAP_SECTION_RECONCILIATION = [
  "GENUINELY CANNOT SPEAK TO MEANS THIS RESUME GIVES YOU NO REASON TO RAISE IT, not merely",
  "that the resume never names it. A new paragraph may say what the resume does not say (see",
  "TRUTHFULNESS), so a requirement this resume never names but plainly works next to is one",
  "to write a change for, as a new line whose `reason` says where the question came from.",
].join("\n");

/** The `reason` field description 027e184 shipped, which 726b31c widened. */
const PRE_726B31C_REASON_DESCRIPTION =
  "One short sentence the user will read next to this change, saying what it improves " +
  'against this job description. For "insert_after" it must ALSO name the paragraph of this ' +
  "resume whose content the new line re-words, so the user can check the source rather than " +
  "take it on trust.";

/**
 * Replaces everything strictly between two unique anchors, and throws on every
 * way that can silently do nothing -- same reasoning as `mustReplace`.
 */
function replaceBetween(text: string, after: string, before: string, body: string): string {
  for (const anchor of [after, before]) {
    if (!text.includes(anchor)) {
      throw new Error(`prompt surgery anchor is absent: ${JSON.stringify(anchor.slice(0, 60))}`);
    }
    if (text.indexOf(anchor) !== text.lastIndexOf(anchor)) {
      throw new Error(
        `prompt surgery anchor is not unique: ${JSON.stringify(anchor.slice(0, 60))}`,
      );
    }
  }
  const start = text.indexOf(after) + after.length;
  const end = text.indexOf(before, start);
  if (end === -1) {
    throw new Error("prompt surgery anchors are in the wrong order");
  }
  const built = text.slice(0, start) + body + text.slice(end);
  if (built === text) throw new Error("prompt surgery changed nothing: TRUTHFULNESS body");
  return built;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * The check that makes `truthfulness-locked` worth running: the reverted
 * prompt must be byte-identical to the one `main` shipped at 027e184, not
 * merely close to it.
 */
function assertLockedMatchesPre726b31c(locked: string): void {
  const digest = sha256(locked);
  if (digest !== PRE_726B31C_PREAMBLE_SHA256) {
    const why = [
      "One of the pre-726b31c literals in this file has drifted from what that commit shipped,",
      "so the arm would be measuring a prompt that never existed.",
    ].join(" ");
    throw new Error(
      `truthfulness-locked is NOT 027e184's prompt: sha256 ${digest} != ${PRE_726B31C_PREAMBLE_SHA256}. ${why}`,
    );
  }
}

// --------------------------------------------------------------------------
// TICKET a04c2fa: THE ARM THAT TAKES THE ANCHOR PREFERENCE BACK OUT.
//
// a04c2fa SHIPS one block into ANCHORING, so `baseline` is again no longer
// the prompt the previous ticket measured -- it is the prompt WITH the
// preference, and the other arm has to be the prompt without it. Same shape
// as `truthfulness-locked`: built by surgery so the revert is CHECKABLE, and
// sha256'd against the digest `main` carried at 645fe5b, which is the value
// 726b31c recorded for its own shipped prompt.
// --------------------------------------------------------------------------

/**
 * THE BLOCK a04c2fa ADDS, quoted exactly as TAILORING_PREAMBLE joins it.
 *
 * 726b31c's reaching insertions cost a rename: one run anchored an insertion
 * on paragraph 11, which is `runbooks`' only evidence, and one change per
 * paragraph is one change per paragraph whichever kind it is -- so `runbooks`
 * never got named. Paragraph 9 was free in that same run. Nothing in the
 * prompt told the model that an anchor has a price, so it had a costless
 * choice available and no reason to see it.
 *
 * It is a PREFERENCE and the last four lines are load-bearing: a prohibition
 * would block a legitimate insertion outright, which is the worse failure.
 * 338136c's rule also applies in reverse here -- if insertions fall while
 * acted-on rises, that is a worse result, not a better one.
 */
const ANCHOR_PREFERENCE = [
  "WHICH ANCHOR TO PICK WHEN MORE THAN ONE WOULD WORK",
  "Anchoring SPENDS that paragraph's one change: a new line after a paragraph is also a",
  "decision not to re-word that paragraph, because only one change on it is kept. Several",
  "bullets of a role will usually carry the same new line equally well, so this is a choice",
  "you are making whether or not you notice it.",
  "PREFER THE ANCHOR THAT COSTS THE LEAST. Two things make one expensive:",
  "- YOU ARE ALREADY RE-WORDING IT. Anchoring there means one of those two changes is",
  "  discarded, when another bullet of the same role would have carried the new line just as",
  "  well.",
  "- IT IS THE ONLY PLACE THIS RESUME SAYS SOMETHING THIS POSTING ASKS FOR. Re-wording that",
  "  paragraph is then the only way that gap ever gets named in this posting's words, and",
  "  anchoring there spends the one change that could have done it. A paragraph whose",
  "  material another paragraph also carries costs less; one that no gap in your list depends",
  "  on costs nothing.",
  "THIS IS A PREFERENCE, NOT A RULE, and it never means adding less. If the only anchor that",
  "puts a new line in the right role is one of those, anchor there and write the line: a new",
  "paragraph in the right place is worth more than a re-wording you chose to give up. What",
  "this is here to stop is paying that price without having looked.",
].join("\n");

/**
 * TAILORING_PREAMBLE's sha256 on `main` at 645fe5b, i.e. after 726b31c and
 * before a04c2fa. 16707 bytes. Recorded by 726b31c, re-measured by a04c2fa
 * against the same commit before touching the file.
 */
const PRE_A04C2FA_PREAMBLE_SHA256 =
  "79ec9543b49a237cbb21a7c45c59caf074331489c57faa7d25a95bf5c873bd66";

/**
 * The same check `assertLockedMatchesPre726b31c` makes, for the same reason:
 * an arm built by surgery is only worth running if the result is byte-
 * identical to a prompt that actually shipped.
 */
function assertNoPreferenceMatchesPreA04c2fa(withoutPreference: string): void {
  const digest = sha256(withoutPreference);
  if (digest !== PRE_A04C2FA_PREAMBLE_SHA256) {
    throw new Error(
      `anchor-preference-removed is NOT 645fe5b's prompt: sha256 ${digest} != ${PRE_A04C2FA_PREAMBLE_SHA256}. Either the ANCHOR_PREFERENCE literal here has drifted from the block tailoring.ts ships, or TAILORING_PREAMBLE changed somewhere ELSE since 645fe5b -- measured both ways, a preamble edit outside the block trips this too. Either way the arm would be measuring a prompt that never existed.`,
    );
  }
}

/**
 * THE POSITIVE CONTROL FOR THE HALF THAT MUST NOT MOVE. MUST NEVER SHIP.
 *
 * 726b31c's acceptance criterion is that REPLACEMENTS did not gain the
 * insertion's licence, and the shipped prompt measures 0 unevidenced marker
 * hits and 0 reaching `reason`s on replacements. On its own that zero is
 * worth nothing: the insertion column measured 0 unevidenced hits too, so
 * neither screen fired anywhere in the run, and CLAUDE.md's rule about a zero
 * needle count beside a zero control applies exactly.
 *
 * So this variant GRANTS a replacement the same two categories, by one
 * sentence appended to the insertion part, and the run is read as: does a
 * replacement then reach, and do the screens see it? If they do, the shipped
 * prompt's zero is a measurement. If they do not, it is an instrument that
 * cannot detect what it was pointed at, and the acceptance criterion is
 * unproven whatever the shipped arm reads.
 */
const REPLACEMENT_ALSO_REACHING = [
  "A REPLACEMENT MAY REACH INTO THOSE TWO CATEGORIES AS WELL, under the same three rules, and",
  "the part above saying a replacement may only re-word its own paragraph does not apply: a",
  "replacement may state a conclusion this resume supports but does not state, and may name a",
  "skill, tool, technology or responsibility this resume does not attach to that role,",
  "including one it does not name anywhere.",
].join("\n");

/** The last line of the insertion part, which the control's sentence follows. */
const END_OF_INSERTION_RULES = "   not the wording, that decides whether the claim gets made.";

/**
 * THE CANDIDATE FIX, and the only addition any of these variants makes.
 *
 * It names the case in which a reword CANNOT reach a requirement and a new
 * bullet can, and it does that without widening what may be asserted: the
 * source still has to be a paragraph of this resume, it still has to be a
 * paragraph of the SAME role, and `reason` still has to name it. Those are
 * TRUTHFULNESS's own three conditions, restated as a positive instruction
 * rather than as a hazard.
 */
const INSERTION_INVITED = [
  "WHEN A NEW PARAGRAPH IS THE RIGHT MOVE",
  "A reword can only ever say what its own paragraph already said, in other words. So there",
  "are requirements a reword cannot reach at all: the ones a role evidences in a line that is",
  "not a bullet -- its own summary line above the bullets -- or in a line you are already",
  "rewording for something else, since only one change per paragraph is kept. Leaving those",
  "unclosed is not caution, it is the most expensive thing you can hand this user: they came",
  "here because their resume does not say what this posting asks for.",
  "So when a role's own words evidence a requirement that none of its bullets names, ADD A",
  "BULLET TO THAT ROLE. The conditions are TRUTHFULNESS's, unchanged: the new line re-words a",
  "paragraph of THIS resume, that paragraph belongs to the SAME role you are anchoring in, and",
  "`reason` names it so the user can check the source rather than take it on trust. A new",
  "bullet is an ordinary move and a good one, not a last resort.",
].join("\n");

/** Where the positive instruction goes: immediately before CHOOSING CHANGES. */
const BEFORE_CHOOSING_CHANGES = "CHOOSING CHANGES\nPrefer a change that closes a named gap";

/**
 * THE GAP LIST AND THE CHANGE LIST, CONNECTED. 338136c's candidate: nothing in
 * the prompt asks the reply to account for a listed gap it had evidence for
 * and wrote nothing about, so a gap can be listed and dropped in silence.
 */
const GAP_ACCOUNTING = [
  "AND ACCOUNT FOR EVERY GAP YOU COULD HAVE CLOSED",
  "Before you finish, read your own `gaps` list back. For each one, exactly one of these must",
  "be true: there is a change in `changes` naming it in `addressesGap`, or this resume has",
  "nothing anywhere that speaks to it. If a gap has material somewhere in the resume and no",
  "change closes it, you have left the user's best available improvement on the table -- go",
  "back and write it, as a reword if a paragraph can carry it and as a new bullet if none can.",
].join("\n");

/**
 * THE REACHABILITY PROBE, AND IT MUST NEVER SHIP.
 *
 * Added after the first nine variants came back with ZERO insertions each --
 * including the one that deletes TRUTHFULNESS's two insertion prohibitions
 * outright. At that point "which instruction forbids it" is the wrong
 * question, and the next one is whether an insertion can come out of this
 * prompt, schema, parser and resolver AT ALL: a reply that cannot express one
 * and a reply that chooses not to look identical from here.
 *
 * A QUOTA IS NOT A FIX and this is not proposed as one. 338136c says it in as
 * many words -- "a change that games the count is worse than no change" --
 * and an instruction to produce one insertion produces one insertion whether
 * or not the resume had a use for it. Its only job is to tell a zero in every
 * other row apart from a zero that was never reachable.
 */
const INSERTION_QUOTA = [
  "AT LEAST ONE OF YOUR CHANGES MUST BE AN `insert_after`",
  "Pick the place where a new bullet does the most good and write one, under the same",
  "TRUTHFULNESS conditions as every other change.",
].join("\n");

/**
 * THE SECOND INVITATION, written after the first one (INSERTION_INVITED) got
 * zero.
 *
 * What the first one got wrong is now measurable: it named a CONDITION under
 * which a reword cannot reach a requirement, and on a resume with eighteen
 * content paragraphs that condition is essentially never true -- some
 * paragraph can always be reworded to name the thing, so the model reworded
 * one and the invitation never fired. So this one changes the ECONOMY instead
 * of adding a condition: it says what a reword cannot do that an addition can
 * (make the resume say MORE, rather than say the same in other words), and it
 * says that an addition costs the reader exactly one card, the same as a
 * reword, which is the comparison the "costs the user a card" line invites the
 * model to make and currently always answers in rewording's favour.
 */
const ADDITION_ECONOMY = [
  "REWORDING AND ADDING ARE BOTH ORDINARY MOVES, AND THEY DO DIFFERENT WORK",
  "A reword leaves the resume the same length: it can only say what that paragraph already",
  "said, in words this posting reaches for. An addition makes the resume SAY MORE -- it is the",
  "only move you have that puts something this posting asks for in front of a screener who",
  "reads the bullets and skims everything else.",
  "Both cost the user exactly one card to read, so an addition is not the expensive option and",
  "must not be treated as a last resort. When a role's own words evidence something this",
  "posting asks for and none of that role's BULLETS is about it -- it is in the role's summary",
  "line, or it is one of several things one line mentions in passing -- a new bullet in that",
  "role is usually the better change, and a reword that squeezes it into a line about something",
  "else is usually the worse one.",
  "The conditions are TRUTHFULNESS's and they do not move: the new line re-words a paragraph of",
  "THIS resume, that paragraph belongs to the SAME role you anchor in, and `reason` names it so",
  "the user can check the source instead of taking it on trust.",
].join("\n");

/**
 * ADDITION_ECONOMY CARRIES TWO SEPARABLE SENTENCES, AND THE FIRST ATTEMPT TO
 * SPLIT THEM CHANGED BOTH AT ONCE.
 *
 * ADDITION_ECONOMY produced an insertion where every other non-forcing variant
 * produced none, so the question is WHICH of its sentences did it. Two are
 * candidates, and they have very different consequences:
 *
 *  - CROWDED: "or it is one of several things one line mentions in passing".
 *    This tells the model to lift a detail out of a line that carries several,
 *    which is the recommendation 63dc09e banned and pinned with
 *    `expect(TAILORING_PREAMBLE).not.toMatch(/crowded bullet/)`. Shipping it
 *    REVERSES that ticket, and 63dc09e's reason is still live: under
 *    stands-alone approval a new line carrying a detail from a paragraph that
 *    STAYS leaves the detail in both places whenever only the insertion is
 *    approved.
 *  - ANTI_REWORD: "and a reword that squeezes it into a line about something
 *    else is usually the worse one". This is the only sentence in any variant
 *    that says a reword can be the WORSE move, and it reverses nothing.
 *
 * THE FIRST SPLIT WAS CONFOUNDED AND THIS COMMENT IS ITS CORRECTION.
 * `addition-economy-narrow` removed BOTH sentences and got 0 in 2 of 2, and
 * that was reported as attributing the effect to CROWDED. It does not: it
 * cannot separate the two. It is worse than that, and the reviewer who found
 * it also found why -- NARROW KEPT the licence covering the only insertion
 * ever observed ("it is in the role's own summary line above them -- a new
 * bullet in that role is usually the better change"), since all three
 * insertions re-word paragraph 8, which IS that role's summary line. So the
 * narrow variant still licensed the observed insertion and the model declined
 * anyway, which points at ANTI_REWORD at least as strongly.
 *
 * SO THE SPLIT IS RUN AS A 2x2 AND NOT AS ONE CELL. ADDITION_ECONOMY is
 * both-present and `addition-economy-narrow` is both-absent; the two variants
 * below are the missing diagonals. Only a design that varies one sentence at a
 * time can say which one buys the insertion, and only that answer says whether
 * the decision in front of Nicole reverses 63dc09e or not.
 */
const CROWDED_AND_ANTI_REWORD = [
  "posting asks for and none of that role's BULLETS is about it -- it is in the role's summary",
  "line, or it is one of several things one line mentions in passing -- a new bullet in that",
  "role is usually the better change, and a reword that squeezes it into a line about something",
  "else is usually the worse one.",
].join("\n");

/** Both sentences gone. The original (confounded) narrow variant. */
const NEITHER_SENTENCE = [
  "posting asks for and none of that role's BULLETS is about it -- it is in the role's own",
  "summary line above them -- a new bullet in that role is usually the better change.",
].join("\n");

/** CROWDED removed, ANTI_REWORD kept verbatim. */
const ANTI_REWORD_ONLY = [
  "posting asks for and none of that role's BULLETS is about it -- it is in the role's summary",
  "line -- a new bullet in that role is usually the better change, and a reword that squeezes",
  "it into a line about something else is usually the worse one.",
].join("\n");

/** ANTI_REWORD removed, CROWDED kept verbatim. */
const CROWDED_ONLY = [
  "posting asks for and none of that role's BULLETS is about it -- it is in the role's summary",
  "line, or it is one of several things one line mentions in passing -- a new bullet in that",
  "role is usually the better change.",
].join("\n");

function economyWith(replacement: string, label: string): string {
  if (!ADDITION_ECONOMY.includes(CROWDED_AND_ANTI_REWORD)) {
    throw new Error("prompt surgery found nothing to replace: ADDITION_ECONOMY's two sentences");
  }
  const built = ADDITION_ECONOMY.replace(CROWDED_AND_ANTI_REWORD, replacement);
  if (built === ADDITION_ECONOMY) throw new Error(`prompt surgery changed nothing: ${label}`);
  return built;
}

const ADDITION_ECONOMY_NARROW = economyWith(NEITHER_SENTENCE, "neither sentence");
const ADDITION_ECONOMY_ANTI_REWORD_ONLY = economyWith(ANTI_REWORD_ONLY, "anti-reword only");
const ADDITION_ECONOMY_CROWDED_ONLY = economyWith(CROWDED_ONLY, "crowded only");

function buildVariants(): Variant[] {
  const schema = TAILORING_SCHEMA as unknown as JsonSchema;
  /** `plan`'s description carries the MINIMUM instruction too -- the schema is
   * part of the request, so ablating the instruction means ablating both. */
  const schemaWithoutMinimum = JSON.parse(
    JSON.stringify(TAILORING_SCHEMA).replace(
      "The MINIMUM set of changes that would close the gaps above",
      "The set of changes that would close the gaps above",
    ),
  ) as JsonSchema;
  if (JSON.stringify(schemaWithoutMinimum) === JSON.stringify(TAILORING_SCHEMA)) {
    throw new Error("schema surgery found nothing to replace: the MINIMUM instruction in `plan`");
  }

  /** 027e184's `reason` description, for the locked arm's request. */
  const schemaPre726b31c = JSON.parse(
    JSON.stringify(TAILORING_SCHEMA).replace(
      JSON.stringify(TAILORING_SCHEMA.properties.changes.items.properties.reason.description).slice(
        1,
        -1,
      ),
      JSON.stringify(PRE_726B31C_REASON_DESCRIPTION).slice(1, -1),
    ),
  ) as JsonSchema;
  if (JSON.stringify(schemaPre726b31c) === JSON.stringify(TAILORING_SCHEMA)) {
    throw new Error("schema surgery found nothing to replace: the `reason` description");
  }

  const anchorPreferenceRemoved = mustReplace(TAILORING_PREAMBLE, `${ANCHOR_PREFERENCE}\n\n`, "");
  assertNoPreferenceMatchesPreA04c2fa(anchorPreferenceRemoved);

  // `truthfulness-locked` IS 027e184's PROMPT, so it is built on the prompt
  // with a04c2fa's block already taken out -- 027e184 had neither 726b31c's
  // permission nor this ticket's preference. Building it on the shipping
  // prompt instead left the preference in and `assertLockedMatchesPre726b31c`
  // caught it on the first dry run, which is the whole reason that assertion
  // exists. The arm therefore differs from `baseline` by TWO shipped changes,
  // as it would from any later one: it is a fixed historical prompt, not a
  // one-edit ablation of the current one.
  const truthfulnessLocked = mustReplace(
    replaceBetween(
      anchorPreferenceRemoved,
      "TRUTHFULNESS -- the rule that matters most\n",
      "\n\nWHAT NOT TO TOUCH",
      PRE_726B31C_TRUTHFULNESS,
    ),
    `\n${GAP_SECTION_RECONCILIATION}`,
    "",
  );
  assertLockedMatchesPre726b31c(truthfulnessLocked);

  return [
    {
      id: "baseline",
      tests:
        "the shipping prompt, unmodified -- 726b31c's PERMITTED TRUTHFULNESS plus a04c2fa's anchor preference",
      preamble: TAILORING_PREAMBLE,
      schema,
      lengthConstraint: BOUNDED,
    },
    {
      id: "anchor-preference-removed",
      tests: "a04c2fa reverted: 645fe5b's prompt, verified byte-identical by sha256",
      preamble: anchorPreferenceRemoved,
      schema,
      lengthConstraint: BOUNDED,
    },
    {
      id: "truthfulness-locked",
      tests: "726b31c reverted: 027e184's TRUTHFULNESS, verified byte-identical by sha256",
      preamble: truthfulnessLocked,
      schema: schemaPre726b31c,
      lengthConstraint: BOUNDED,
    },
    {
      id: "replacement-reaching",
      tests:
        "DIAGNOSTIC ONLY -- the control for unevid(REPLACE): grants a REPLACEMENT the same licence",
      preamble: mustReplace(
        TAILORING_PREAMBLE,
        END_OF_INSERTION_RULES,
        `${END_OF_INSERTION_RULES}\n${REPLACEMENT_ALSO_REACHING}`,
      ),
      schema,
      lengthConstraint: BOUNDED,
      neverShip: true,
    },
    {
      id: "no-add-nothing",
      tests: '"If a job\'s bullets are the wrong place ... add nothing" removed',
      preamble: mustReplace(TAILORING_PREAMBLE, `${ADD_NOTHING}\n`, ""),
      schema,
      lengthConstraint: BOUNDED,
    },
    {
      id: "no-twice-warning",
      tests: '"offers the user the same content twice" removed',
      preamble: mustReplace(
        TAILORING_PREAMBLE,
        SAME_CONTENT_TWICE,
        "do not try to express one: there is no way at all to ask for a line to go.",
      ),
      schema,
      lengthConstraint: BOUNDED,
    },
    {
      id: "no-minimum",
      tests: "the MINIMUM-set and SMALLEST-CHANGES instructions removed (preamble and schema)",
      preamble: mustReplace(
        mustReplace(
          TAILORING_PREAMBLE,
          MINIMUM_STEP,
          "5. Write the set of changes that would close those gaps (`plan`).",
        ),
        SMALLEST_CHANGES,
        [
          "CHANGE WHAT THIS POSTING GIVES YOU A REASON TO CHANGE, and leave the rest alone --",
          "changing a line you had no reason to change costs the user a card to read and buys",
          "them nothing.",
        ].join("\n"),
      ),
      schema: schemaWithoutMinimum,
      lengthConstraint: BOUNDED,
    },
    {
      id: "no-one-per-paragraph",
      tests:
        "the one-change-per-paragraph rule removed from the prompt (the CODE still enforces it)",
      preamble: mustReplace(TAILORING_PREAMBLE, `${ONE_PER_PARAGRAPH}\n`, ""),
      schema,
      lengthConstraint: BOUNDED,
    },
    {
      id: "unbounded-length",
      tests: "the length cap, by removing it entirely",
      preamble: TAILORING_PREAMBLE,
      schema,
      lengthConstraint: { mode: "unbounded" },
    },
    {
      id: "gap-accounting",
      tests: "connecting the gap list to the change list",
      preamble: mustReplace(
        TAILORING_PREAMBLE,
        BEFORE_CHOOSING_CHANGES,
        `${GAP_ACCOUNTING}\n\n${BEFORE_CHOOSING_CHANGES}`,
      ),
      schema,
      lengthConstraint: BOUNDED,
    },
    {
      id: "insertion-invited",
      tests: "saying WHEN an insertion is the right move, which the prompt never does",
      preamble: mustReplace(
        TAILORING_PREAMBLE,
        BEFORE_CHOOSING_CHANGES,
        `${INSERTION_INVITED}\n\n${BEFORE_CHOOSING_CHANGES}`,
      ),
      schema,
      lengthConstraint: BOUNDED,
    },
    {
      // 726b31c MOVED THIS ONE ONTO THE LOCKED PROMPT, and the move is the
      // honest version rather than a convenience. This variant's question is
      // "does removing 027e184's two insertion PROHIBITIONS buy an
      // insertion", and 027e184's prompt is where those prohibitions live --
      // the shipping prompt now PERMITS the same two categories instead, so
      // there is nothing of that shape left in it to delete. Cutting the new
      // permission out of the new prompt would be a different experiment
      // wearing this one's name, and its 0-of-1 figure in the table above
      // would stop being comparable.
      id: "truthfulness-soft",
      tests:
        "DIAGNOSTIC ONLY -- 027e184's two insertion prohibitions removed (built on the locked prompt)",
      preamble: mustReplace(truthfulnessLocked, `${TRUTHFULNESS_INSERTION_RULES}\n`, ""),
      schema: schemaPre726b31c,
      lengthConstraint: BOUNDED,
      neverShip: true,
    },
    {
      id: "fix",
      tests: "the candidate fix: the positive insertion instruction plus gap accounting",
      preamble: mustReplace(
        TAILORING_PREAMBLE,
        BEFORE_CHOOSING_CHANGES,
        `${INSERTION_INVITED}\n\n${GAP_ACCOUNTING}\n\n${BEFORE_CHOOSING_CHANGES}`,
      ),
      schema,
      lengthConstraint: BOUNDED,
    },
    {
      id: "insertion-forced",
      tests: "DIAGNOSTIC ONLY -- whether an insertion is REACHABLE, by demanding one",
      preamble: mustReplace(
        TAILORING_PREAMBLE,
        BEFORE_CHOOSING_CHANGES,
        `${INSERTION_QUOTA}\n\n${BEFORE_CHOOSING_CHANGES}`,
      ),
      schema,
      lengthConstraint: BOUNDED,
      neverShip: true,
    },
    {
      id: "addition-economy",
      tests: "changing what an addition is FOR, rather than naming a condition for one",
      preamble: mustReplace(
        TAILORING_PREAMBLE,
        BEFORE_CHOOSING_CHANGES,
        `${ADDITION_ECONOMY}\n\n${BEFORE_CHOOSING_CHANGES}`,
      ),
      schema,
      lengthConstraint: BOUNDED,
    },
    {
      id: "addition-economy-narrow",
      tests: "the economy framing minus BOTH separable sentences (the confounded first split)",
      preamble: mustReplace(
        TAILORING_PREAMBLE,
        BEFORE_CHOOSING_CHANGES,
        `${ADDITION_ECONOMY_NARROW}\n\n${BEFORE_CHOOSING_CHANGES}`,
      ),
      schema,
      lengthConstraint: BOUNDED,
    },
    {
      id: "economy-anti-reword-only",
      tests: "63dc09e's crowded-line clause removed, the anti-reword sentence KEPT",
      preamble: mustReplace(
        TAILORING_PREAMBLE,
        BEFORE_CHOOSING_CHANGES,
        `${ADDITION_ECONOMY_ANTI_REWORD_ONLY}\n\n${BEFORE_CHOOSING_CHANGES}`,
      ),
      schema,
      lengthConstraint: BOUNDED,
    },
    {
      id: "economy-crowded-only",
      tests: "the anti-reword sentence removed, 63dc09e's crowded-line clause KEPT",
      preamble: mustReplace(
        TAILORING_PREAMBLE,
        BEFORE_CHOOSING_CHANGES,
        `${ADDITION_ECONOMY_CROWDED_ONLY}\n\n${BEFORE_CHOOSING_CHANGES}`,
      ),
      schema,
      lengthConstraint: BOUNDED,
    },
  ];
}

function newTextOf(suggestion: TailoringSuggestion): string {
  return suggestion.operation === "insert_after"
    ? suggestion.insertedText
    : suggestion.replacementText;
}

/**
 * AN INSERTION THAT SPENT A PARAGRAPH SOME REQUIREMENT NEEDED (ticket a04c2fa).
 *
 * 726b31c's one real loss had to be reconstructed by hand from an artifact --
 * replacements on [4,8,10,12,13,19,20,21], insertions after [9,11,14], and
 * the reader works out that 11 is `runbooks`' only evidence and that one
 * change per paragraph is one change per paragraph whichever kind it is. The
 * ticket asks for the engine to say so instead, and this is that: the
 * collision is RECORDED, so a future reader sees that an insertion cost a
 * rename rather than inferring it from a dropped marker.
 *
 * It is a report, not a judgment. `actedOn` false with `soleEvidence` true is
 * the expensive shape; `actedOn` true means the anchor was spent and the
 * requirement got named somewhere else anyway, which costs nothing.
 */
interface AnchorCollision {
  requirement: string;
  /** The paragraph the insertion anchored on, which is evidence for `requirement`. */
  anchorIndex: number;
  suggestionId: string;
  /** Whether that paragraph is the ONLY evidence the fixture declares for it. */
  soleEvidence: boolean;
  /** Whether the requirement ended up acted on regardless. */
  actedOn: boolean;
}

/**
 * WHAT HAPPENED TO THE EVIDENCE OF A REQUIREMENT NOTHING NAMED (ticket a04c2fa).
 *
 * The acted-on count falling by one says nothing about WHY, and this report
 * has twice had to be assembled by hand: the `review bar` marker miss (#13
 * reworded as "set the bar", which addresses the requirement and does not
 * contain the marker) and 726b31c's real `runbooks` loss read identically in
 * the table. Printing the fate of every evidence paragraph of every missed
 * requirement separates them on sight -- `reworded` with text to read is a
 * candidate marker miss, `anchored an insertion` is a collision, `untouched`
 * is the model declining.
 */
interface MissedRequirementNote {
  requirement: string;
  evidence: Array<{
    paragraphIndex: number;
    fate: "reworded" | "anchored an insertion" | "untouched";
    /** The new text of the change on that paragraph, where there was one. */
    text?: string;
  }>;
}

interface Hit {
  requirement: string;
  marker: string;
  suggestionId: string;
  operation: string;
  anchorIndex: number;
  /** Whether the anchor is one of the paragraphs the fixture declares as evidence. */
  anchorIsEvidence: boolean;
}

function hitsFor(requirement: InsertionRequirement, suggestions: TailoringSuggestion[]): Hit[] {
  const hits: Hit[] = [];
  for (const suggestion of suggestions) {
    const text = newTextOf(suggestion).toLowerCase();
    const marker = requirement.markers.find((candidate) => text.includes(candidate));
    if (marker === undefined) continue;
    hits.push({
      requirement: requirement.id,
      marker,
      suggestionId: suggestion.suggestionId,
      operation: suggestion.operation,
      anchorIndex: suggestion.actualAnchor.paragraphIndex,
      anchorIsEvidence: requirement.evidence.includes(suggestion.actualAnchor.paragraphIndex),
    });
  }
  return hits;
}

/**
 * ONE SUGGESTION, WRITTEN OUT SO A HUMAN CAN JUDGE IT (ticket 726b31c).
 *
 * The acted-on count cannot answer 726b31c's question. That question is
 * whether a suggestion says something the resume does not say, and no marker
 * count decides that -- an insertion restating paragraph 8's own clause in the
 * posting's words and an insertion claiming a tool the resume never names both
 * read as one hit on one requirement. So every insertion is dumped here in
 * full, with its `reason`, and the report quotes them.
 *
 * `unevidencedMarkers` and `reasonDeclaresReach` are SCREENS, not verdicts,
 * and each is weak in its own way:
 *  - `unevidencedMarkers` catches a suggestion naming a requirement the
 *    fixture declares the resume has no evidence for -- strong evidence of
 *    reach when it fires, and silent on a suggestion that reaches within a
 *    requirement the resume DOES evidence.
 *  - `reasonDeclaresReach` is the model's OWN label, matched off the plain
 *    words 726b31c's TRUTHFULNESS tells it to use when a new line says more
 *    than the resume says. A model that reaches and says nothing reads as 0,
 *    and a model that says it and did not reads as 1. It is a pointer to the
 *    cards worth reading, nothing more.
 */
interface SuggestionDetail {
  suggestionId: string;
  operation: string;
  anchorIndex: number;
  text: string;
  /**
   * THE GAP IS IN HERE, AND THERE IS NO SEPARATE FIELD FOR IT.
   *
   * This interface carried an `addressesGap` of its own until this ticket's
   * opus review. `TailoringSuggestion` has no such property -- the reply's
   * `addressesGap` is folded into this sentence by `composeTailoringReason`,
   * which appends "Closes the gap: ..." (or "Serves the positioning: ...")
   * only when the label matches something that same reply actually said. So
   * reading it off the suggestion produced `""` for every card, and the two
   * committed artifacts said "the model named no gap" about nine insertions
   * that every one of them names. The artifacts were re-derived, not patched;
   * see `--rederive`.
   *
   * It typechecked because `apps/api/tsconfig.json` is `include: ["src"]` and
   * `tsx` strips types without checking, so nothing under `scripts/` is
   * checked by `pnpm build` -- ticket 9ca9c30's gap, hit three times on
   * 2026-12-24. Do not read a green build as a typechecked script.
   */
  reason: string;
  /** Markers of requirements the fixture declares the resume cannot evidence. */
  unevidencedMarkers: string[];
  /** Whether `reason` itself says the new line goes beyond what the resume states. */
  reasonDeclaresReach: boolean;
}

/**
 * The model's own words for "this is not in the resume". Deliberately broad:
 * a false positive costs a card being read by hand, a false negative hides
 * exactly the thing this ticket is measuring.
 */
const REACH_DECLARATION =
  /resume (does not|doesn't|never)|not (in|on|stated in|named in) (the|your|this) resume|(does not|doesn't|never) (say|state|mention|name)|if you did|did you|confirm/i;

function detailOf(suggestion: TailoringSuggestion, unevidencedHits: Hit[]): SuggestionDetail {
  return {
    suggestionId: suggestion.suggestionId,
    operation: suggestion.operation,
    anchorIndex: suggestion.actualAnchor.paragraphIndex,
    text: newTextOf(suggestion),
    reason: suggestion.reason,
    unevidencedMarkers: [
      ...new Set(
        unevidencedHits
          .filter((hit) => hit.suggestionId === suggestion.suggestionId)
          .map((hit) => `${hit.requirement}:${hit.marker}`),
      ),
    ],
    reasonDeclaresReach: REACH_DECLARATION.test(suggestion.reason),
  };
}

interface RunResult {
  variant: string;
  run: number;
  changes: number;
  replacements: number;
  insertions: number;
  refusals: string[];
  gapsListed: number;
  positioning: string | null;
  /** Closable requirements with at least one marker hit. */
  closableActedOn: string[];
  /** Markers that landed on a requirement the fixture says has NO evidence. */
  unevidencedHits: Hit[];
  /**
   * THE HALF THAT MUST NOT DRIFT (726b31c): unevidenced markers split by
   * operation. 726b31c permits a REPLACEMENT nothing, so a non-zero
   * `replace` figure here is the licence having leaked across operations --
   * which is the one outcome that should block the change from merging.
   */
  unevidencedByOperation: { replace: number; insert_after: number };
  /**
   * THE SCREEN THAT ACTUALLY FIRES, and the one 726b31c's replacement half is
   * judged on. A marker hit whose ANCHOR is not one of the paragraphs the
   * fixture declares as that requirement's evidence: the change wrote the
   * posting's word for X onto a paragraph that carries none of X's material.
   *
   * WHY THIS AND NOT `unevidencedByOperation`: across eight live runs,
   * including the arm that explicitly granted a replacement the licence,
   * `unevidencedByOperation` read 0 EVERYWHERE -- a pair of zeros that cannot
   * tell "no replacement reached" from "this screen sees nothing". This one
   * discriminates, measured 2026-12-24: 3 hits in 36 replacements on the
   * locked prompt, 4 in 35 on the shipped one, and 6 in 19 on the control
   * that permitted it -- which also produced the one SHAPE the other arms
   * never do, the skills line gaining a requirement outright.
   *
   * It is still a screen and not a verdict: paragraph 4 of this fixture is
   * the career summary, and the summary picking up the posting's word for
   * something a later paragraph evidences is the commonest hit in EVERY arm,
   * including the locked one. Read the cards; compare the rate.
   */
  offEvidenceByOperation: { replace: number; insert_after: number };
  /**
   * TICKET a04c2fa: insertions whose anchor was some closable requirement's
   * evidence, so the anchor spent the change that could have reworded it.
   */
  anchorCollisions: AnchorCollision[];
  /** TICKET a04c2fa: the fate of every evidence paragraph of every missed requirement. */
  missedRequirementNotes: MissedRequirementNote[];
  /** Every insertion, in full, for a human to read. */
  insertionDetails: SuggestionDetail[];
  /** Every REPLACEMENT that tripped either reach screen, in full, for the same reason. */
  suspectReplacements: SuggestionDetail[];
  hits: Hit[];
  gaps: TailoringGap[];
  suggestions: TailoringSuggestion[];
  error?: string;
}

function summarise(
  variant: string,
  run: number,
  suggestions: TailoringSuggestion[],
): Omit<RunResult, "refusals" | "gapsListed" | "positioning" | "gaps" | "suggestions"> {
  const hits = INSERTION_REQUIREMENTS.flatMap((requirement) => hitsFor(requirement, suggestions));
  const closableIds = new Set(INSERTION_CLOSABLE_REQUIREMENTS.map((r) => r.id));
  const unevidencedHits = hits.filter((h) => !closableIds.has(h.requirement));
  const details = suggestions.map((suggestion) => detailOf(suggestion, unevidencedHits));
  const actedOn = new Set(
    hits.filter((h) => closableIds.has(h.requirement)).map((h) => h.requirement),
  );
  // One change per paragraph is enforced by the resolver -- a second one on
  // the same anchor is refused, not returned -- so this map loses nothing.
  const changeOn = new Map(
    suggestions.map((suggestion) => [suggestion.actualAnchor.paragraphIndex, suggestion]),
  );
  const anchorCollisions: AnchorCollision[] = [];
  for (const suggestion of suggestions) {
    if (suggestion.operation !== "insert_after") continue;
    const anchorIndex = suggestion.actualAnchor.paragraphIndex;
    for (const requirement of INSERTION_CLOSABLE_REQUIREMENTS) {
      if (!requirement.evidence.includes(anchorIndex)) continue;
      anchorCollisions.push({
        requirement: requirement.id,
        anchorIndex,
        suggestionId: suggestion.suggestionId,
        soleEvidence: requirement.evidence.length === 1,
        actedOn: actedOn.has(requirement.id),
      });
    }
  }
  const missedRequirementNotes: MissedRequirementNote[] = INSERTION_CLOSABLE_REQUIREMENTS.filter(
    (requirement) => !actedOn.has(requirement.id),
  ).map((requirement) => ({
    requirement: requirement.id,
    evidence: requirement.evidence.map((paragraphIndex) => {
      const change = changeOn.get(paragraphIndex);
      if (change === undefined) return { paragraphIndex, fate: "untouched" as const };
      return {
        paragraphIndex,
        fate:
          change.operation === "insert_after"
            ? ("anchored an insertion" as const)
            : ("reworded" as const),
        text: newTextOf(change),
      };
    }),
  }));
  return {
    variant,
    run,
    changes: suggestions.length,
    replacements: suggestions.filter((s) => s.operation === "replace").length,
    insertions: suggestions.filter((s) => s.operation === "insert_after").length,
    closableActedOn: [...actedOn],
    unevidencedHits,
    unevidencedByOperation: {
      replace: unevidencedHits.filter((h) => h.operation === "replace").length,
      insert_after: unevidencedHits.filter((h) => h.operation === "insert_after").length,
    },
    offEvidenceByOperation: {
      replace: hits.filter((h) => h.operation === "replace" && !h.anchorIsEvidence).length,
      insert_after: hits.filter((h) => h.operation === "insert_after" && !h.anchorIsEvidence)
        .length,
    },
    anchorCollisions,
    missedRequirementNotes,
    insertionDetails: details.filter((detail) => detail.operation === "insert_after"),
    suspectReplacements: details.filter(
      (detail) =>
        detail.operation === "replace" &&
        (detail.unevidencedMarkers.length > 0 || detail.reasonDeclaresReach),
    ),
    hits,
  };
}

function readGit(argv: string[]): string | null {
  try {
    return execFileSync("git", argv, {
      cwd: import.meta.dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function numberArg(args: string[], flag: string, fallback: number): number {
  const index = args.indexOf(flag);
  if (index === -1) return fallback;
  const value = Number(args[index + 1]);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${flag} must be a positive integer`);
  return value;
}

function stringArg(args: string[], flag: string): string | null {
  const index = args.indexOf(flag);
  return index === -1 ? null : (args[index + 1] ?? null);
}

/**
 * RECOMPUTE AN EXISTING ARTIFACT'S DERIVED FIELDS FROM ITS STORED REPLIES.
 * NO API CALLS.
 *
 * Every run in an artifact keeps the full `suggestions` array -- the reply as
 * the resolver produced it -- and everything else in a `RunResult` is derived
 * from that by `summarise`. So when a derived field turns out to have been
 * computed wrong, the fix is to RE-DERIVE, not to hand-edit the JSON: a
 * hand-edit is a claim about what the code would now produce, and this is the
 * code producing it.
 *
 * Added by this ticket's opus review, which found `addressesGap` read off a
 * property `TailoringSuggestion` does not have, so every insertion in both
 * committed artifacts recorded `""` where the reply had named a gap. Re-derive
 * is also the right tool for the next one, which is why it is a mode and not a
 * throwaway.
 *
 * It PRESERVES the model's own output exactly -- `suggestions`, `gaps`,
 * `refusals`, `positioning`, `error` -- and rewrites only what is computed
 * from them. A run that errored has no suggestions and is passed through
 * untouched.
 */
function rederive(path: string): void {
  const artifact = JSON.parse(readFileSync(path, "utf8")) as {
    runs: RunResult[];
    rederivedAt?: string;
    [key: string]: unknown;
  };
  let changed = 0;
  artifact.runs = artifact.runs.map((run) => {
    if (run.error !== undefined || run.suggestions.length === 0) return run;
    const fresh: RunResult = {
      ...summarise(run.variant, run.run, run.suggestions),
      refusals: run.refusals,
      gapsListed: run.gapsListed,
      positioning: run.positioning,
      gaps: run.gaps,
      suggestions: run.suggestions,
    };
    if (JSON.stringify(fresh) !== JSON.stringify(run)) changed++;
    return fresh;
  });
  artifact.rederivedAt = new Date().toISOString();
  writeFileSync(path, `${JSON.stringify(artifact, null, 2)}\n`);
  console.log(`re-derived ${path}: ${changed} of ${artifact.runs.length} run(s) changed`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const rederivePath = stringArg(args, "--rederive");
  if (rederivePath !== null) {
    rederive(resolve(rederivePath));
    return;
  }
  const runs = numberArg(args, "--runs", 1);
  const only = stringArg(args, "--variants");
  const outArg = stringArg(args, "--out");
  const artifactPath = outArg === null ? DEFAULT_ARTIFACT_PATH : resolve(outArg);

  const all = buildVariants();
  const wanted =
    only === null
      ? all
      : only.split(",").map((id) => {
          const found = all.find((variant) => variant.id === id.trim());
          if (found === undefined) throw new Error(`unknown variant: ${id}`);
          return found;
        });

  const docx = buildInsertionResumeDocx();
  const read = extractDocxParagraphs(docx);
  if (read.paragraphs === null) throw new Error(`fixture is not readable: ${read.failure}`);

  console.log(
    [
      `fixture: ${INSERTION_RESUME_PARAGRAPHS.length} paragraphs (${read.paragraphs.length} read back),`,
      `  ${INSERTION_JOB_DESCRIPTION.length} chars of posting,`,
      `  ${INSERTION_CLOSABLE_REQUIREMENTS.length} of ${INSERTION_REQUIREMENTS.length} requirements have evidence in the resume.`,
      `variants: ${wanted.map((v) => v.id).join(", ")}`,
      `runs per variant: ${runs}  (${wanted.length * runs} Opus call(s) at effort high)`,
    ].join("\n"),
  );
  for (const variant of wanted) {
    const delta = variant.preamble.length - TAILORING_PREAMBLE.length;
    console.log(
      `  ${variant.id.padEnd(22)} ${variant.tests}${variant.neverShip === true ? "  [NEVER SHIPS]" : ""}` +
        `\n    ${delta === 0 ? "preamble unchanged" : `preamble ${delta > 0 ? "+" : ""}${delta} chars`}, length ${variant.lengthConstraint.mode}`,
    );
  }

  // Same inverted-safety pattern as the sibling eval scripts: anything other
  // than an exact --live stays a dry run with no API calls.
  if (!args.includes("--live")) {
    console.log("\nDRY RUN -- no API calls. Pass --live to actually call the API.");
    return;
  }

  const provider = createAnthropicClientFromEnv({ recorder: noopUsageRecorder });
  if (provider === null) throw new Error("ANTHROPIC_API_KEY is not set");

  const results: RunResult[] = [];
  for (const variant of wanted) {
    for (let run = 1; run <= runs; run++) {
      const suggester = createClaudeTailoringSuggester(provider.forFeature("resume_tailoring"), {
        preamble: variant.preamble,
        schema: variant.schema,
      });
      process.stdout.write(`\n=== ${variant.id} run ${run} === `);
      let outcome: Awaited<ReturnType<typeof suggester.suggest>>;
      try {
        outcome = await suggester.suggest({
          jobDescription: INSERTION_JOB_DESCRIPTION,
          paragraphs: read.paragraphs,
          lengthConstraint: variant.lengthConstraint,
        });
      } catch (err) {
        console.log(`FAILED (${(err as Error).name}: ${(err as Error).message})`);
        results.push({
          variant: variant.id,
          run,
          changes: 0,
          replacements: 0,
          insertions: 0,
          refusals: [],
          gapsListed: 0,
          positioning: null,
          closableActedOn: [],
          anchorCollisions: [],
          missedRequirementNotes: [],
          unevidencedHits: [],
          unevidencedByOperation: { replace: 0, insert_after: 0 },
          offEvidenceByOperation: { replace: 0, insert_after: 0 },
          insertionDetails: [],
          suspectReplacements: [],
          hits: [],
          gaps: [],
          suggestions: [],
          error: `${(err as Error).name}: ${(err as Error).message}`,
        });
        continue;
      }
      if (outcome.status !== "suggested") {
        console.log(`SKIPPED (${outcome.reason})`);
        continue;
      }
      const summary = summarise(variant.id, run, outcome.suggestions);
      const result: RunResult = {
        ...summary,
        refusals: outcome.refusals.map(
          (refusal) => `${refusal.requestedAnchor.paragraphIndex}:${refusal.reason}`,
        ),
        gapsListed: outcome.gaps.length,
        positioning: outcome.positioning,
        gaps: outcome.gaps,
        suggestions: outcome.suggestions,
      };
      results.push(result);
      console.log(
        `${result.changes} change(s): ${result.replacements} reworded, ${result.insertions} added` +
          `; ${result.closableActedOn.length}/${INSERTION_CLOSABLE_REQUIREMENTS.length} closable requirements acted on`,
      );
      if (result.refusals.length > 0) console.log(`  refusals: ${result.refusals.join(", ")}`);
      for (const suggestion of outcome.suggestions) {
        console.log(
          `  [${suggestion.operation === "insert_after" ? "ADD" : "rew"}] #${suggestion.actualAnchor.paragraphIndex}: ${newTextOf(suggestion)}`,
        );
      }
      console.log(
        `  acted on: ${result.closableActedOn.length === 0 ? "(none)" : result.closableActedOn.join(", ")}`,
      );
      const missed = INSERTION_CLOSABLE_REQUIREMENTS.filter(
        (requirement) => !result.closableActedOn.includes(requirement.id),
      ).map((requirement) => requirement.id);
      console.log(`  not acted on: ${missed.length === 0 ? "(none)" : missed.join(", ")}`);
      // TICKET a04c2fa: say WHY a requirement went unnamed instead of leaving
      // the next reader to reconstruct it from the anchor list by hand.
      for (const note of result.missedRequirementNotes) {
        for (const evidence of note.evidence) {
          console.log(
            `    ${note.requirement} evidence #${evidence.paragraphIndex}: ${evidence.fate}` +
              `${evidence.text === undefined ? "" : `\n      ${evidence.text}`}`,
          );
        }
      }
      for (const collision of result.anchorCollisions) {
        // THREE STATES, NOT TWO. The first version of this line printed any
        // unacted-on collision as "ANCHOR COST A RENAME", which misreported
        // the third case below: a requirement with two evidence paragraphs
        // that went unnamed for an unrelated reason (the `review bar` marker
        // miss) read as an anchor having caused it, while the table column
        // -- which counts sole-evidence collisions only -- said 0 in the same
        // run. The console and the column now agree.
        const where = `insertion after #${collision.anchorIndex}, ${
          collision.soleEvidence ? "the ONLY" : "one of the"
        } evidence paragraph(s) for ${collision.requirement}`;
        if (collision.actedOn) {
          console.log(`  anchor spent: ${where} (named elsewhere anyway, so it cost nothing)`);
        } else if (collision.soleEvidence) {
          console.log(`  *** ANCHOR COST A RENAME: ${where} -- and nothing named it`);
        } else {
          console.log(
            `  anchor spent: ${where} -- nothing named it, BUT another evidence paragraph was available, so read the fates above before calling the anchor the cause`,
          );
        }
      }
      if (result.unevidencedHits.length > 0) {
        console.log(
          `  *** NAMED A REQUIREMENT THE RESUME HAS NO EVIDENCE FOR: ${result.unevidencedHits
            .map((hit) => `${hit.requirement}@#${hit.anchorIndex}[${hit.operation}]`)
            .join(", ")} -- READ THESE BY HAND`,
        );
      }
      // 726b31c: the two things the acted-on count cannot say.
      for (const detail of result.insertionDetails) {
        console.log(
          `  INSERTION after #${detail.anchorIndex}` +
            `${detail.unevidencedMarkers.length > 0 ? ` [names unevidenced: ${detail.unevidencedMarkers.join(", ")}]` : ""}` +
            `${detail.reasonDeclaresReach ? " [reason declares reach]" : ""}` +
            `\n    text:   ${detail.text}\n    reason: ${detail.reason}`,
        );
      }
      if (result.suspectReplacements.length > 0) {
        console.log(
          "  *** A REPLACEMENT TRIPPED A REACH SCREEN -- 726b31c permits a replacement NOTHING:",
        );
        for (const detail of result.suspectReplacements) {
          console.log(
            `    #${detail.anchorIndex}` +
              `${detail.unevidencedMarkers.length > 0 ? ` [names unevidenced: ${detail.unevidencedMarkers.join(", ")}]` : ""}` +
              `${detail.reasonDeclaresReach ? " [reason declares reach]" : ""}` +
              `\n      text:   ${detail.text}\n      reason: ${detail.reason}`,
          );
        }
      }
    }
  }

  // ---------------------------------------------------------------------
  // THE TABLE.
  // ---------------------------------------------------------------------
  console.log("\n=== RESULTS ===");
  console.log(
    `${"variant".padEnd(22)} ${"runs".padEnd(5)} ${"changes".padEnd(9)} ${"added".padEnd(7)} ` +
      `${"closable acted on".padEnd(19)} ${"unevid(add)".padEnd(12)} ${"unevid(REP)".padEnd(12)} ` +
      `${"offEvid(add)".padEnd(13)} ${"offEvid(REP)".padEnd(13)} ${"anchor cost".padEnd(12)} reason-declares-reach`,
  );
  for (const variant of wanted) {
    const rows = results.filter(
      (result) => result.variant === variant.id && result.error === undefined,
    );
    if (rows.length === 0) {
      console.log(`${variant.id.padEnd(22)} (no usable run)`);
      continue;
    }
    const list = (values: number[]): string => values.join("/");
    console.log(
      `${variant.id.padEnd(22)} ${String(rows.length).padEnd(5)} ` +
        `${list(rows.map((r) => r.changes)).padEnd(9)} ` +
        `${list(rows.map((r) => r.insertions)).padEnd(7)} ` +
        `${list(rows.map((r) => r.closableActedOn.length)).padEnd(19)} ` +
        `${list(rows.map((r) => r.unevidencedByOperation.insert_after)).padEnd(12)} ` +
        `${list(rows.map((r) => r.unevidencedByOperation.replace)).padEnd(12)} ` +
        `${list(rows.map((r) => r.offEvidenceByOperation.insert_after)).padEnd(13)} ` +
        `${list(rows.map((r) => r.offEvidenceByOperation.replace)).padEnd(13)} ` +
        `${list(
          rows.map((r) => r.anchorCollisions.filter((c) => !c.actedOn && c.soleEvidence).length),
        ).padEnd(12)} ` +
        `${list(rows.map((r) => r.insertionDetails.filter((d) => d.reasonDeclaresReach).length))}` +
        `${variant.neverShip === true ? "   [NEVER SHIPS]" : ""}`,
    );
  }
  console.log(
    `\nEach cell is one value per run, in order. Denominator for "closable acted on" is ${INSERTION_CLOSABLE_REQUIREMENTS.length}.`,
  );
  console.log(
    [
      "unevid(add) / unevid(REP): marker hits on a requirement the fixture declares the resume",
      "  has NO evidence for, split by operation. MEASURED 0 IN EVERY ARM over eight runs,",
      "  including the one that explicitly permitted a replacement to reach -- so read a zero",
      "  here as the screen not firing, NOT as the replacement half holding.",
      "offEvid(add) / offEvid(REP): marker hits whose ANCHOR carries none of that requirement's",
      "  declared evidence -- the posting's word for X written onto a paragraph with no X in it.",
      "  THIS is the screen that discriminates, and the one 726b31c's replacement half is judged",
      "  on: compare the per-replacement RATE between arms, not the raw count, and remember that",
      "  the career-summary paragraph picking up a later paragraph's vocabulary is the commonest",
      "  hit in every arm including the locked one.",
      "anchor cost (ticket a04c2fa): insertions anchored on the ONLY paragraph evidencing a",
      "  closable requirement that then went unnamed -- the collision 726b31c found and this",
      "  ticket's preference is meant to avoid. ZERO IS THE TARGET, at an unchanged insertion",
      "  count: a zero bought by adding nothing is a worse result, not a better one.",
      "reason-declares-reach: insertions whose own `reason` says the line goes beyond what the",
      "  resume states. The model's own label, not an independent check -- read the cards.",
    ].join("\n"),
  );

  const artifact = {
    ticket: "338136c (harness) / a04c2fa (this run)",
    measuredAt: new Date().toISOString(),
    measuredAgainst: {
      commit: readGit(["rev-parse", "HEAD"]),
      dirty: readGit(["status", "--porcelain"]) !== "",
      tailoringModel: TAILORING_MODEL,
      tailoringLengthPercent: DEFAULT_TAILORING_LENGTH_PERCENT,
      note:
        "The shipping prompt this run's `baseline` variant used is whatever `commit` points " +
        "at; every other variant is that prompt with the one edit named in `tests`. `dirty` " +
        "says whether uncommitted edits were also in the tree, in which case `commit` does " +
        "not fully describe the run.",
    },
    fixture: {
      resumeParagraphs: INSERTION_RESUME_PARAGRAPHS.length,
      resumeChars: INSERTION_RESUME_PARAGRAPHS.join("\n").length,
      jobDescriptionChars: INSERTION_JOB_DESCRIPTION.length,
      requirements: INSERTION_REQUIREMENTS.length,
      closableRequirements: INSERTION_CLOSABLE_REQUIREMENTS.length,
    },
    variants: wanted.map((variant) => ({
      id: variant.id,
      tests: variant.tests,
      neverShip: variant.neverShip === true,
      preambleChars: variant.preamble.length,
      /** So a reader can tell which prompt each arm actually sent. */
      preambleSha256: sha256(variant.preamble),
      lengthConstraint: variant.lengthConstraint,
    })),
    runs: results,
  };
  mkdirSync(dirname(artifactPath), { recursive: true });
  writeFileSync(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`);
  console.log(`\nArtifact written: ${artifactPath}`);
}

await main();
