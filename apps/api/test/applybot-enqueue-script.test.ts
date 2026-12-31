import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

// --------------------------------------------------------------------------
// TICKET `a492791`: THE OPERATOR CLI READS ITS OWN SOURCE BACK.
//
// WHY A SOURCE-READING TEST, WHICH IS NOT THIS SUITE'S USUAL SHAPE. The
// boundary pin lives in test/applybot-submit-worker.test.ts and is the real
// guarantee: a row with `origin = 'operator'` fills nothing and submits
// nothing, however it was created. But that test enqueues directly, as every
// worker test does -- so NOTHING IN THE SUITE OBSERVES WHICH ORIGIN THE
// SCRIPT ACTUALLY PASSES. Changing `scripts/applybot-enqueue.ts`'s one
// literal from `"operator"` to `"user"` left the entire `apps/api` suite
// green before this file existed (measured, not assumed -- mutant M3 in this
// ticket's battery), and that single word is the difference between a
// debugging affordance and a real application sent to a real employer for
// somebody who pressed nothing.
//
// The alternative -- running the script in a test -- is not available and
// should not be made available: it is a process that talks to a database
// named on the command line, and the ticket that wrote this file says in its
// own notes "do not run this script against her data while testing". Reading
// the source is the cheap, honest version of the same question.
//
// IT IS DELIBERATELY NOT A GENERAL DENYLIST. It asserts one thing about one
// kind of file: nothing under scripts/ may claim a user pressed a button.
// The previous denylist on this project (`ca53c77` deleted it) grew to
// twenty-one tokens and died with its subject; this one has a single rule
// and will fail loudly if the rule stops making sense.
// --------------------------------------------------------------------------

const SCRIPTS_DIR = new URL("../scripts", import.meta.url).pathname;
const ENQUEUE_SCRIPT = `${SCRIPTS_DIR}/applybot-enqueue.ts`;

/**
 * A call to `enqueueApplyJob` whose argument list mentions the string
 * `"user"`. Matched as a CALL rather than as a bare literal on purpose: the
 * word `user` is everywhere in prose, in `userId`, and in this script's own
 * header, which explains why a test may pass `"user"` and a script may not.
 * Anchoring on the bare token would be the "anchor on a string that occurs
 * once" trap CLAUDE.md documents, pointed at this file's own comments.
 */
const ENQUEUE_CALL_AS_USER = /enqueueApplyJob\((?:[^()]|\([^()]*\))*"user"/;
const ENQUEUE_CALL_AS_OPERATOR = /enqueueApplyJob\((?:[^()]|\([^()]*\))*"operator"/;

function scriptFiles(): string[] {
  return readdirSync(SCRIPTS_DIR)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => `${SCRIPTS_DIR}/${name}`);
}

describe("scripts/applybot-enqueue.ts (ticket a492791)", () => {
  it("enqueues as 'operator', and that literal is the one thing holding the refusal up", () => {
    const source = readFileSync(ENQUEUE_SCRIPT, "utf8");
    expect(source).toMatch(ENQUEUE_CALL_AS_OPERATOR);
    expect(source).not.toMatch(ENQUEUE_CALL_AS_USER);
  });

  it("no script in this package claims a user pressed anything", () => {
    // THE GENERALISATION, and the reason this ticket marked the ROW rather
    // than guarding the CLI: the hazard is not this script, it is the next
    // one. "Enqueue a job to reproduce the issue" is an ordinary thing to
    // tell an agent working in this repository, and a script that enqueues
    // as `'user'` asserts something only an authenticated request can know.
    const offenders = scriptFiles().filter((file) =>
      ENQUEUE_CALL_AS_USER.test(readFileSync(file, "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  it("no longer describes itself as a stopgap for the Apply button", () => {
    // The ticket's third acceptance criterion, and it is not cosmetic: the
    // header read "The real entry point will be the 'Apply with ApplyBot'
    // button; until then this is the way to put a job on the queue", which
    // described a build state that had ended long before the script became
    // dangerous. A reader who believed it would conclude the script was the
    // sanctioned way in. Both halves of the retired sentence are banned, the
    // same way `ca53c77` banned both halves of the false presence copy it
    // replaced.
    const source = readFileSync(ENQUEUE_SCRIPT, "utf8");
    expect(source).not.toContain("The real entry point will be");
    expect(source).not.toContain("until then this is the way");
    // And it says what it IS -- that the row it creates cannot be filled --
    // so the refusal a user meets is explained where they will look for it.
    expect(source).toContain("origin = 'operator'");
  });
});
