# 6732623 — the prototypes, run against documents they did not design

Not a third spike. The prototypes from 7506927 (substitution) and 0641e62
(insertion) are taken as given and **unmodified** — this directory adds no
engine code, only the harness that runs them against real documents and the
instruments needed to judge the result.

## Why this exists

Nicole found the methodological hole in both spikes:

> "its almost like we knew the test would happen and left enough room to put
> stuff in each section"

Each spike authored the fixtures *and* the edits applied to them. "16 of 17
insertions applied cleanly" was marking its own homework. This directory
removes both halves of that circularity: the documents were authored by
someone else, and the anchors are chosen by a structural rule
(`edit-plan.mjs`, rules A / B / B′) rather than by anyone picking a paragraph
that has room.

## The corpus, graded — this matters more than the pass rate

| | authored by | designed around this feature? | what a result here is worth |
|---|---|---|---|
| `nicole-1-tech` | Nicole | **yes** | real document, but the feature was built for it |
| `nicole-2-nontech` | Nicole | **yes** | same |
| `friend-1` | a friend of Nicole's, for his own job search, with no knowledge of this project | **no** | the first non-circular evidence this feature has had |

A failure on `friend-1` outweighs a pass on Nicole's two. A pass on
`friend-1` is the only non-circular pass on record. **Three documents is still
three documents**, and all three share one absence: none of them contains a
text box or an exact-height table row, so every text-box and exact-row finding
in this project still rests on self-authored fixtures plus Nicole's eye.

## Files

| file | what it is |
|---|---|
| `survey.mjs` | structure, hazards, section/page geometry, per-paragraph census. No text, ever. |
| `font-metrics.mjs` | dependency-free TrueType reader (head/hhea/hmtx/cmap) — real glyph advances |
| `linewrap.mjs` | a **measured** line-breaker, and the ablation knob that blames spike 2's two constants separately |
| `flow.mjs` | document-order vertical flow **including tables** and multi-column sections |
| `calibrate.mjs` | the calibrate-or-impeach run: both constants measured, ablated, compared |
| `failure-shapes.mjs` | spike 2's three failure shapes, re-measured on real documents |
| `edit-plan.mjs` | **blind** anchor selection — the methodological fix |
| `run-real.mjs` | runs both prototypes, in the correct order, with two negative controls |
| `budget.mjs` | how many bullets each document absorbs before the page count rises; orphan risk |
| `leak-scan.py` | proves no document content reached the repo. RAW git, never `rtk`. |
| `out/*.txt` | the logs, sanitised (fingerprints redacted) |

Run with `node <script>.mjs /workspace/docx-samples/real/*.docx`. The documents
are gitignored and are not in this repository. `node_modules` is a symlink farm
into the 0641e62 worktree; `pnpm install` was not run (memory was tight).

## Data handling

The three documents are real personal data — Nicole's own in two cases, a
**third party's** in the case of `friend-1`. Statement of what happened to
each derived artefact:

- **Committed**: the scripts in this directory and the logs in `out/`. The
  logs contain paragraph indices, character counts, style ids, element names,
  point measurements and page counts. They contain **no document text**.
- **Redacted before committing**: `survey.mjs` and `run-real.mjs` print an
  8-hex-character SHA-256 prefix per paragraph so two runs can be compared
  without the text existing in a log. Those are derived from the documents, so
  `out/survey.txt` and `out/edit-runs.txt` were passed through
  `sed 's/fp=[0-9a-f]{8}/fp=[redacted]/'` before being added. Re-run the
  scripts locally to get them back.
- **Not committed, and gitignored**: `/workspace/docx-samples/real/` (the three
  originals) and `/workspace/docx-samples/real-validation/` (20 edited copies
  plus `HOW-TO-READ-THESE.txt`). Both are under `docx-samples/`, which
  `.gitignore` line 14 excludes. They are outside every worktree so they
  survive this one being removed.
- **Verified**: `leak-scan.py` builds the word 5-gram set of every visible
  string in all three documents and searches (1) every file in the worktree,
  (2) `git cat-file --batch-all-objects --batch` — raw, which walks
  unreachable blobs too, (3) `git log -p --all` — raw. Zero matches. At N=4
  it finds four, every one of them industry boilerplate ("root cause
  analysis" and friends) in repository fixtures that predate these documents;
  none in anything written here. `rtk git log -p` was not used for any
  does-this-exist check, per CLAUDE.md.
- Nothing was read from, written to or derived from the `jobsearch` database.
  No dev server was touched, no migration was run, no test database was used,
  and the apps/api suite was not run.
- The synthetic text this harness generates is tagged `ADDED-BY-TEST:` /
  `REWRITTEN-BY-TEST:` so generated text can never be mistaken for a real
  document's content, in Word or in a grep.

## The findings

See the git-bug comment on 6732623 — that is the durable artefact. In short:

1. **Substitution: 12 of 12 applied across the three documents**, every output
   valid, only `word/document.xml` changed. On `nicole-1-tech`, 3 of 4 rewritten
   bullets spanned two runs with different formatting, so intra-sentence
   formatting inside those bullets is gone.
2. **Insertion: 11 of 18 requested anchors applied, 7 refused** — and all seven
   refusals are on `nicole-1-tech`, where **every** list's last item carries a
   `w:sectPr`, so "append a bullet to this role" is refused for every role in
   the document. Retrying one item earlier (rule B′) applies 6 of 6 cleanly,
   but the new bullet always lands second-to-last.
3. **The page boundary is the only one of spike 2's three failure shapes that
   occurs at all.** `nicole-2-nontech` goes from one page to two. The fixed-height
   text box and the exact-height row are absent from all three documents.
4. **The line estimator is impeached as an absolute instrument.** Its own page
   count is wrong on all three documents, in both directions — too high on
   Nicole's two, and too low on `friend-1`, where it misses 62 of 67 paragraphs
   because they live in table cells. The 0.50 em advance over-estimates width
   by 10.7–11.7% where it can be measured; the 1.15 em line box under-estimates
   by 4% for Lato and 16% for Playfair Display, and the two errors partially
   cancel by luck.
5. **The stale-handle defect reproduces, and worse**: 5 of 6 insertions land
   after a paragraph that was never approved, on every one of the three
   documents, in files that pass every automated check.
