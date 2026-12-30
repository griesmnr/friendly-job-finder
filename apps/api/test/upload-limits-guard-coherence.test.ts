import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// --------------------------------------------------------------------------
// EVERY READ GUARD IN upload-limits.test.ts MUST SIT UNDER ITS OWN TEST'S
// BUDGET -- checked, not maintained by reading (ticket f8913e0).
//
// THE DEFECT THIS EXISTS TO CATCH. `readOneResponse(socket, buffered, N)`
// rejects after N ms with "timed out waiting for an HTTP response". vitest
// independently fails the enclosing `it` after its own budget with the
// generic "Test timed out in 5000ms". If N is not smaller than that budget
// the guard can NEVER fire: the budget always wins first, the specific
// diagnostic is unreachable, and the file reads as protected while being
// strictly worse off than with no guard at all. This has happened SEVEN
// times in that file's history (tickets 340ed9b, b4c254d).
//
// WHY A CHECK AND NOT A TYPE. `b4c254d` made `timeoutMs` required, so the
// compiler now rejects an OMITTED guard -- which was five of the seven. It
// cannot reject a guard that is present and wrong, which was the other two:
// the original `SHORT_TIMEOUT_MS * 10` (6,000ms) and `SHORT_TIMEOUT_MS * 20`
// (12,000ms) against 5,000ms budgets were written out in full and simply
// incoherent. `readOneResponse(socket, buffered, 60_000)` still compiles. A
// required parameter closes omission; only a check closes incoherence.
//
// WHY A TEST THAT READS THE FILE, AND NOT THE OTHER TWO MECHANISMS. The
// ticket left the choice open between a lint-style check, a test that reads
// the file, and a helper that takes both numbers and refuses an incoherent
// pair. This is the second, because:
//
//  * The budget is NOT reachable at runtime. See the block comment on
//    `defaultBudgetMs` below: under vitest 2.1.9 the task object carries no
//    `timeout` field at all, so a runtime helper cannot be TOLD the real
//    budget -- it can only be told a number its caller claims is the budget.
//    That restates the budget as a THIRD hand-maintained number beside the
//    other two, which is the shape that failed seven times. A check that
//    reads the source reads the budget the author actually wrote on `it`.
//  * Only a reader of the source can see SEQUENTIAL guards. A per-call
//    helper sees one number at a time and cannot know that two 3,000ms
//    guards share one 5,000ms budget (see ACKNOWLEDGED_SEQUENTIAL_OVERCOMMIT
//    below -- that case is real and pre-existing).
//  * It is gate-visible with no new infrastructure. `apps/api`'s `test`
//    script is plain `vitest run`, so this runs in the same suite the merge
//    gate already runs; a custom lint rule would need Biome plumbing Biome
//    does not have, and would not run in the gate's test step.
//
// IT VERIFIES THE PAIR; IT NEVER COMPUTES ONE FROM THE OTHER. Both numbers
// are read as authored -- the guard from the call site, the budget from the
// `it` that encloses it -- and compared. Nothing here suggests, derives or
// edits a guard value. Deriving `guard = f(budget)` was proposed on
// `b4c254d` and measured to be actively harmful; `readOneResponse`'s own doc
// comment now records why, and `defaultBudgetMs` below records the
// measurement.
//
// A CHECK THAT CANNOT FAIL IS NOT EVIDENCE, and here the artefact IS a
// check, so that applies twice over. Every way this walker could read a
// budget WRONGLY is itself a failure, never a skip:
//
//  * an unresolvable guard or budget expression fails (it is not ignored),
//  * a guard call outside any `it` fails (no budget can be established),
//  * a guard call with no third argument fails,
//  * a `readOneResponse` call the test-body walk did not reach fails, by
//    comparing against a whole-file count of the same callee,
//  * finding zero guards at all fails,
//  * an `it`/`test`/`describe` form this walker does not understand fails --
//    `it.each(...)()`, `it.skipIf(...)()`, `describe.each(...)()`, a
//    multi-dot chain, `it.todo`,
//  * an options object carrying a property whose NAME is not statically
//    knowable fails: a spread (`{ ...opts }`), a computed key
//    (`{ ["timeout"]: N }`), a method or an accessor could each hide a
//    `timeout` this walker would otherwise never see.
//
// A BUDGET DECLARED ON THE ENCLOSING `describe` IS READ, not ignored. Probed
// on this branch under vitest 2.1.9: `describe(name, { timeout: N }, fn)` and
// `describe(name, fn, N)` both bind every test inside, an inner `it`'s own
// budget overrides the suite's, and an inner `describe`'s overrides an outer
// one's. The walker tracks suite options on the way down to match. It did not
// before f8913e0's review, and that was the ticket's own named worst case:
// with the budget hoisted to `describe(..., { timeout: 20_000 })` the walker
// read 5,000ms and reported a 12,000ms guard as unable to ever fire --
// specific, confident and false -- while the same hoist at `{ timeout: 2_000 }`
// passed a genuinely incoherent pair.
//
// WHAT IT DELIBERATELY DOES NOT COVER, stated rather than over-claimed: the
// list above used to say every `it` form it did not understand fails, and the
// review refuted that. It finds guards by the helper's NAME, so a call that
// reaches `readOneResponse` under another name is never examined at all --
// `const read = readOneResponse; read(s, b, 60_000)`, a `.call`/`.apply`/
// `.bind`, or an import rename. The whole-file count cannot catch those
// either: it counts calls to the same name. Nothing in this file is written
// that way, and the check is GREEN on such a mutant; that is a known limit,
// not a claim. The sequential sum likewise accounts for guard time only, not
// for a `setTimeout` sleep spending the same budget (named as a follow-up at
// review).
//
// Its own catching power is demonstrated in the second describe block below,
// which runs the same analysis over inline source fragments carrying the two
// real historical values, the synthetic `60_000`, and every budget form it
// claims to read -- including the two the review found it read wrongly.
// --------------------------------------------------------------------------

const TARGET_RELATIVE_PATH = "test/upload-limits.test.ts";
const TARGET_PATH = fileURLToPath(new URL("./upload-limits.test.ts", import.meta.url));
const GUARD_HELPER_NAME = "readOneResponse";

/**
 * THE BUDGET OF A TEST THAT DECLARES NONE, and why reading it here is the
 * opposite of the derivation this ticket forbids.
 *
 * Measured under vitest 2.1.9 (ticket b4c254d's review, re-probed on
 * f8913e0): `getCurrentTest()` is importable, but the task object carries no
 * `timeout` field at all -- the key list is identical for a default-budget
 * test and one declared `it(..., 15_000)`. The only reachable number is
 * `__vitest_worker__.config.testTimeout`, which returns **5000 in both
 * cases**, and also inside `it(..., { timeout: 9_000 }, ...)`. It is the
 * package default, never the per-test override.
 *
 * That is exactly why a DERIVED guard is harmful: inside the 15,000ms test a
 * guard computed from `config.testTimeout` would come out around 4,000ms --
 * TIGHTER than the 12,000ms guard that exists because that handler
 * deliberately sleeps 2,400ms -- and would fire under load with a confident,
 * specific, false "timed out waiting for an HTTP response". A specific wrong
 * diagnosis is worse than a generic one.
 *
 * And it is exactly why reading it HERE is correct: this value is consulted
 * only for a test that declares no budget of its own, and for such a test the
 * package default IS the effective budget. The property that made it useless
 * for derivation -- that it reports the package default and nothing else --
 * is the property that makes it right for this one question. A per-test
 * budget is never taken from here; it is read from the `it` call as authored.
 */
function defaultBudgetMs(): number {
  const worker = (globalThis as { __vitest_worker__?: { config?: { testTimeout?: unknown } } })
    .__vitest_worker__;
  const value = worker?.config?.testTimeout;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(
      `cannot read vitest's default test budget (__vitest_worker__.config.testTimeout was ${JSON.stringify(
        value,
      )}). This check must not guess it: a wrong default would either hide a real incoherence or invent one.`,
    );
  }
  return value;
}

interface GuardSite {
  /** The source text of the third argument, e.g. "SHORT_TIMEOUT_MS * 4". */
  readonly expression: string;
  readonly valueMs: number;
  readonly line: number;
}

interface TestSite {
  readonly name: string;
  readonly line: number;
  readonly budgetMs: number;
  /** "declared on `it`" or "vitest's package default". */
  readonly budgetSource: string;
  readonly guards: readonly GuardSite[];
}

interface Analysis {
  readonly tests: readonly TestSite[];
  /** Problems that make the analysis itself untrustworthy. Never empty-and-ignored. */
  readonly instrumentFailures: readonly string[];
  /** `readOneResponse` calls found anywhere in the file, including outside tests. */
  readonly totalGuardCalls: number;
}

const RECOGNIZED_TEST_CALLEES = new Set([
  "it",
  "test",
  "it.only",
  "test.only",
  "it.skip",
  "test.skip",
  "it.fails",
  "test.fails",
  "it.concurrent",
  "test.concurrent",
]);

/**
 * Suite callees whose arguments this check knows how to read. vitest's
 * `describe` (and its `suite` alias) take the same budget forms as `it`, and
 * apply them to every test inside -- so an unrecognized one is a failure for
 * exactly the reason an unrecognized `it` is.
 */
const RECOGNIZED_SUITE_CALLEES = new Set([
  "describe",
  "suite",
  "describe.only",
  "suite.only",
  "describe.skip",
  "suite.skip",
  "describe.concurrent",
  "suite.concurrent",
  "describe.sequential",
  "suite.sequential",
]);

function calleeText(node: ts.CallExpression): string | undefined {
  const target = node.expression;
  if (ts.isIdentifier(target)) return target.text;
  if (ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression)) {
    return `${target.expression.text}.${target.name.text}`;
  }
  return undefined;
}

function looksLikeTestCallee(text: string | undefined): boolean {
  if (text === undefined) return false;
  return text === "it" || text === "test" || text.startsWith("it.") || text.startsWith("test.");
}

function looksLikeSuiteCallee(text: string | undefined): boolean {
  if (text === undefined) return false;
  return (
    text === "describe" ||
    text === "suite" ||
    text.startsWith("describe.") ||
    text.startsWith("suite.")
  );
}

/**
 * Resolves a numeric expression the way a reader would: literals, `const`
 * identifiers bound to numbers, and arithmetic over those. Returns undefined
 * for anything else -- which every caller turns into a FAILURE, not a skip.
 */
function resolveNumber(
  node: ts.Expression,
  consts: ReadonlyMap<string, number>,
): number | undefined {
  if (ts.isNumericLiteral(node)) {
    const value = Number(node.text);
    return Number.isFinite(value) ? value : undefined;
  }
  if (ts.isIdentifier(node)) return consts.get(node.text);
  if (ts.isParenthesizedExpression(node)) return resolveNumber(node.expression, consts);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    const inner = resolveNumber(node.operand, consts);
    return inner === undefined ? undefined : -inner;
  }
  if (ts.isBinaryExpression(node)) {
    const left = resolveNumber(node.left, consts);
    const right = resolveNumber(node.right, consts);
    if (left === undefined || right === undefined) return undefined;
    switch (node.operatorToken.kind) {
      case ts.SyntaxKind.AsteriskToken:
        return left * right;
      case ts.SyntaxKind.PlusToken:
        return left + right;
      case ts.SyntaxKind.MinusToken:
        return left - right;
      case ts.SyntaxKind.SlashToken:
        return right === 0 ? undefined : left / right;
      default:
        return undefined;
    }
  }
  return undefined;
}

/**
 * Every `const NAME = <number>` in the file, at any nesting depth.
 *
 * Flat rather than scope-aware on purpose: a name declared twice is recorded
 * as an instrument failure rather than silently resolved to whichever
 * declaration the walk reached last. SHORT_TIMEOUT_MS lives inside a
 * `describe` body and TRUNCATED_UPLOAD_RESPONSE_TIMEOUT_MS at module level,
 * so depth has to be allowed; ambiguity does not.
 */
function collectNumericConsts(source: ts.SourceFile): {
  consts: Map<string, number>;
  duplicates: string[];
} {
  const consts = new Map<string, number>();
  const duplicates: string[] = [];
  const walk = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const name = node.name.text;
      const value = resolveNumber(node.initializer, consts);
      if (value !== undefined) {
        const existing = consts.get(name);
        if (existing !== undefined && existing !== value) duplicates.push(name);
        consts.set(name, value);
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  return { consts, duplicates };
}

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

interface DeclaredBudget {
  /** The budget this call declares, where this check can read it. */
  readonly valueMs?: number;
  /** Source text of a declared budget that could not be resolved to a number. */
  readonly unresolvable?: string;
  /** How it was written, e.g. "{ timeout: 15_000 }" -- for the failure message. */
  readonly asWritten?: string;
  /** Reasons the declaration cannot be read at all. Never empty-and-ignored. */
  readonly failures: readonly string[];
}

/** A budget declared on an enclosing `describe`, inherited by tests inside it. */
interface SuiteBudget {
  readonly valueMs?: number;
  readonly unresolvable?: string;
  /** e.g. 'declared on the enclosing `describe("block")` as { timeout: 20_000 }'. */
  readonly source: string;
}

function nameOf(call: ts.CallExpression, source: ts.SourceFile): string {
  const nameArg = call.arguments[0];
  if (nameArg === undefined) return "(unnamed)";
  return ts.isStringLiteralLike(nameArg) ? nameArg.text : nameArg.getText(source);
}

/**
 * The budget declared ON one `it`/`test`/`describe` call, read from its
 * post-name arguments exactly as authored. vitest accepts `(name, fn)`,
 * `(name, fn, timeout)`, `(name, { timeout }, fn)` and `(name, fn, { timeout })`,
 * for suites as well as tests.
 *
 * AN OBJECT PROPERTY IS READ ONLY WHERE ITS NAME IS STATICALLY KNOWABLE.
 * `{ timeout: N }`, `{ "timeout": N }` and the shorthand `{ timeout }` all
 * name their property in the source, so all three are read -- the shorthand
 * through the same `const` map a guard expression uses. A spread, a computed
 * key, a method and an accessor do not, so each is an instrument FAILURE: any
 * of them could carry a `timeout` that would otherwise be read as "no budget
 * declared". f8913e0's review measured what that costs -- with
 * `const timeout = 2_000; it(..., { timeout }, ...)` this check reported the
 * budget as 5,000ms, where vitest bound 2,000ms, and stayed green over two
 * incoherent 3,000ms guards.
 */
function readDeclaredBudget(
  call: ts.CallExpression,
  callee: string,
  consts: ReadonlyMap<string, number>,
  source: ts.SourceFile,
  fileName: string,
): DeclaredBudget {
  const failures: string[] = [];
  const line = lineOf(source, call);
  let valueMs: number | undefined;
  let unresolvable: string | undefined;
  let asWritten: string | undefined;

  const take = (value: number | undefined, text: string, written: string): void => {
    if (value === undefined) unresolvable = text;
    else {
      valueMs = value;
      asWritten = written;
    }
  };

  for (const arg of call.arguments.slice(1)) {
    if (ts.isObjectLiteralExpression(arg)) {
      for (const prop of arg.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) {
          if (prop.name.text !== "timeout") continue;
          take(consts.get(prop.name.text), prop.name.text, `{ timeout: ${prop.name.text} }`);
          continue;
        }
        if (
          ts.isPropertyAssignment(prop) &&
          (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
        ) {
          if (prop.name.text !== "timeout") continue;
          const text = prop.initializer.getText(source);
          take(resolveNumber(prop.initializer, consts), text, `{ timeout: ${text} }`);
          continue;
        }
        failures.push(
          `${fileName}:${line}: the options object on \`${callee}\` carries a property this check cannot name statically (\`${prop.getText(
            source,
          )}\`), so a \`timeout\` could be hiding in it and every budget inside would be read as the package default. Write the budget as a plain \`{ timeout: <number> }\` property.`,
        );
      }
    } else if (!ts.isFunctionLike(arg)) {
      const text = arg.getText(source);
      take(resolveNumber(arg, consts), text, text);
    }
  }

  return { valueMs, unresolvable, asWritten, failures };
}

function analyze(fileName: string, text: string, fallbackBudgetMs: number): Analysis {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const instrumentFailures: string[] = [];
  const { consts, duplicates } = collectNumericConsts(source);
  for (const name of duplicates) {
    instrumentFailures.push(
      `${fileName}: the numeric const \`${name}\` is declared more than once, so this check cannot say which value a guard expression means. Rename one.`,
    );
  }

  const tests: TestSite[] = [];
  let guardCallsInsideTests = 0;
  let totalGuardCalls = 0;

  // Pass 1: every `readOneResponse(...)` call anywhere in the file. Compared
  // against the in-test count below so a call the test walk never reached --
  // in a helper, a `beforeEach`, a bare `describe` body -- cannot pass
  // unexamined.
  const countAllGuardCalls = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && calleeText(node) === GUARD_HELPER_NAME) totalGuardCalls += 1;
    ts.forEachChild(node, countAllGuardCalls);
  };
  countAllGuardCalls(source);

  const collectGuards = (node: ts.Node, into: GuardSite[]): void => {
    if (ts.isCallExpression(node) && calleeText(node) === GUARD_HELPER_NAME) {
      guardCallsInsideTests += 1;
      const line = lineOf(source, node);
      const arg = node.arguments[2];
      if (arg === undefined) {
        instrumentFailures.push(
          `${fileName}:${line}: \`${GUARD_HELPER_NAME}\` called with ${node.arguments.length} arguments and no explicit guard, so there is no number to check against the test's budget.`,
        );
      } else {
        const valueMs = resolveNumber(arg, consts);
        if (valueMs === undefined) {
          instrumentFailures.push(
            `${fileName}:${line}: cannot resolve the guard expression \`${arg.getText(source)}\` to a number, so its coherence with the test budget is unverifiable. Express it as a literal, or as arithmetic over \`const\`s declared in this file.`,
          );
        } else {
          into.push({ expression: arg.getText(source), valueMs, line });
        }
      }
    }
    ts.forEachChild(node, (child) => collectGuards(child, into));
  };

  const walk = (node: ts.Node, suite: SuiteBudget | undefined): void => {
    if (ts.isCallExpression(node)) {
      const callee = calleeText(node);

      // A `describe` can declare the budget of every test inside it, in the
      // same forms an `it` accepts (probed under vitest 2.1.9 -- see this
      // file's header). Tracked on the way DOWN, so an inner `it` that
      // declares nothing inherits it; an inner `describe` that declares one
      // replaces it.
      if (looksLikeSuiteCallee(callee)) {
        const line = lineOf(source, node);
        if (callee === undefined || !RECOGNIZED_SUITE_CALLEES.has(callee)) {
          instrumentFailures.push(
            `${fileName}:${line}: \`${
              callee ?? node.expression.getText(source)
            }\` is a suite form this check does not understand, so a budget it declares for the tests inside it cannot be read. Teach this check that form, or use a plain \`describe\`.`,
          );
          return;
        }
        const declared = readDeclaredBudget(node, callee, consts, source, fileName);
        instrumentFailures.push(...declared.failures);
        let inner = suite;
        if (declared.valueMs !== undefined) {
          inner = {
            valueMs: declared.valueMs,
            source: `declared on the enclosing \`${callee}("${nameOf(node, source)}")\` as ${declared.asWritten}`,
          };
        } else if (declared.unresolvable !== undefined) {
          inner = {
            unresolvable: declared.unresolvable,
            source: `declared on the enclosing \`${callee}("${nameOf(node, source)}")\``,
          };
        }
        ts.forEachChild(node, (child) => walk(child, inner));
        return;
      }

      if (looksLikeTestCallee(callee)) {
        const line = lineOf(source, node);
        if (callee === undefined || !RECOGNIZED_TEST_CALLEES.has(callee)) {
          instrumentFailures.push(
            `${fileName}:${line}: \`${
              callee ?? node.expression.getText(source)
            }\` is a test form this check does not understand, so the budget of anything inside it cannot be read. Teach this check that form, or use a plain \`it\`.`,
          );
          return;
        }
        const name = nameOf(node, source);

        // Precedence, as vitest applies it: a budget on the `it` beats one on
        // the enclosing `describe`, which beats the package default. An `it`
        // that declares a budget this check CANNOT read does not fall back to
        // the suite -- that would be guessing; it fails below instead.
        const own = readDeclaredBudget(node, callee, consts, source, fileName);
        instrumentFailures.push(...own.failures);
        let budgetMs = fallbackBudgetMs;
        let budgetSource = "vitest's package default";
        let budgetUnresolvable = own.unresolvable;
        if (own.valueMs !== undefined) {
          budgetMs = own.valueMs;
          budgetSource = `declared on \`${callee}\` as ${own.asWritten}`;
        } else if (own.unresolvable === undefined && suite !== undefined) {
          budgetSource = suite.source;
          if (suite.valueMs !== undefined) budgetMs = suite.valueMs;
          else budgetUnresolvable = suite.unresolvable;
        }

        const guards: GuardSite[] = [];
        for (const arg of node.arguments) collectGuards(arg, guards);

        if (budgetUnresolvable !== undefined && guards.length > 0) {
          instrumentFailures.push(
            `${fileName}:${line}: cannot resolve the test budget \`${budgetUnresolvable}\` to a number, and this test contains ${guards.length} guard(s) that must sit under it.`,
          );
        }
        if (guards.length > 0) {
          tests.push({ name, line, budgetMs, budgetSource, guards });
        }
        return;
      }
    }
    ts.forEachChild(node, (child) => walk(child, suite));
  };
  walk(source, undefined);

  if (totalGuardCalls !== guardCallsInsideTests) {
    instrumentFailures.push(
      `${fileName}: found ${totalGuardCalls} \`${GUARD_HELPER_NAME}\` call(s) in the file but only ${guardCallsInsideTests} inside a recognized test, so ${
        totalGuardCalls - guardCallsInsideTests
      } guard(s) have no enclosing budget this check can read. A guard belongs inside the \`it\` whose budget bounds it.`,
    );
  }

  return { tests, instrumentFailures, totalGuardCalls };
}

function describeTest(site: TestSite): string {
  return `${TARGET_RELATIVE_PATH}:${site.line} "${site.name}" (budget ${site.budgetMs}ms, ${site.budgetSource})`;
}

/** Guards that cannot fire because the enclosing budget expires first. */
function perCallIncoherences(analysis: Analysis): string[] {
  const out: string[] = [];
  for (const site of analysis.tests) {
    for (const guard of site.guards) {
      if (guard.valueMs >= site.budgetMs) {
        out.push(
          `${TARGET_RELATIVE_PATH}:${guard.line}: guard \`${guard.expression}\` = ${guard.valueMs}ms is not under the ${site.budgetMs}ms budget of ${describeTest(
            site,
          )}. It can never fire: vitest's generic "Test timed out in ${site.budgetMs}ms" always arrives first, so this guard's own message is unreachable. Fix the PAIR by deciding which number is wrong -- do not derive one from the other.`,
        );
      }
    }
  }
  return out;
}

/**
 * SEQUENTIAL GUARDS -- covered, not waived out.
 *
 * Guards inside one test are awaited one after another, so the Nth is
 * reachable only if everything before it can finish and still leave more than
 * N ms of budget. The honest bound is therefore the SUM, and a per-call check
 * (the helper mechanism the ticket offered as an alternative) is structurally
 * incapable of seeing it.
 *
 * One real case pre-dates this ticket and is pinned below rather than fixed:
 * the keep-alive test awaits two 3,000ms guards inside one 5,000ms budget, so
 * the second can only fire if the first read finished with over 3,000ms of
 * budget to spare. It is not a live flake -- the first response is a 400 that
 * arrives in tens of milliseconds -- and changing guard values is explicitly
 * out of scope for f8913e0 (each was reasoned individually in 340ed9b and
 * verified under synthetic load).
 *
 * The pin is an EXACT MATCH, not a skip: a new sequential overcommit fails,
 * and so does any change to this one's numbers -- including fixing it, which
 * fails with instructions to delete the entry. It cannot quietly absorb a
 * second case.
 */
const ACKNOWLEDGED_SEQUENTIAL_OVERCOMMIT = [
  {
    testName: "leaves the keep-alive connection usable for the next request",
    guardsMs: [3_000, 3_000],
    budgetMs: 5_000,
  },
] as const;

function sequentialOvercommits(analysis: Analysis): {
  testName: string;
  guardsMs: number[];
  budgetMs: number;
}[] {
  return analysis.tests
    .filter((site) => site.guards.reduce((sum, g) => sum + g.valueMs, 0) > site.budgetMs)
    .map((site) => ({
      testName: site.name,
      guardsMs: site.guards.map((g) => g.valueMs),
      budgetMs: site.budgetMs,
    }));
}

/**
 * Analyzes the real file. Deliberately a function called from inside each
 * test, not module-level state: `__vitest_worker__.config.testTimeout` -- the
 * budget of a test that declares none -- is only populated once a test is
 * running.
 */
function analyzeTargetFile(): Analysis {
  return analyze(TARGET_RELATIVE_PATH, readFileSync(TARGET_PATH, "utf8"), defaultBudgetMs());
}

describe(`${TARGET_RELATIVE_PATH}: every read guard sits under its own test's budget`, () => {
  it("analyzed the file without going blind", () => {
    const analysis = analyzeTargetFile();
    expect(analysis.instrumentFailures).toEqual([]);
    // Non-vacuity: if the helper is renamed, moved or deleted, this check
    // would otherwise pass by examining nothing.
    expect(analysis.totalGuardCalls).toBeGreaterThan(0);
    expect(analysis.tests.length).toBeGreaterThan(0);
  });

  it("has no guard that its enclosing budget would beat to the punch", () => {
    expect(perCallIncoherences(analyzeTargetFile())).toEqual([]);
  });

  it("commits no more total guard time, per test, than that test's budget allows", () => {
    const analysis = analyzeTargetFile();
    // Exact match against the pinned pre-existing case: a NEW overcommit
    // fails here, and so does a change to the pinned one -- INCLUDING fixing
    // it. The instruction for that case has to live in the assertion message
    // and not only in this comment: f8913e0's review measured the failure and
    // found a bare `expected [] to deeply equal [ {...} ]` diff, which tells
    // the developer who fixed the overcommit nothing about why their fix is
    // red or what to delete.
    expect(
      sequentialOvercommits(analysis),
      "the set of tests whose guards sum to more than their own budget has changed. " +
        "If you FIXED a pinned overcommit, that is this check working: delete that entry " +
        "from ACKNOWLEDGED_SEQUENTIAL_OVERCOMMIT at the top of this file (received [] " +
        "against a pinned entry means exactly that). If a NEW test overcommits, fix the " +
        "PAIR -- decide which number is wrong -- rather than adding an entry; the one " +
        "entry pinned here is pre-existing and its reasons are on that constant",
    ).toEqual(
      ACKNOWLEDGED_SEQUENTIAL_OVERCOMMIT.map((entry) => ({
        testName: entry.testName,
        guardsMs: [...entry.guardsMs],
        budgetMs: entry.budgetMs,
      })),
    );
  });

  it("reads every guard in the file, and every pair it read is coherent", () => {
    const analysis = analyzeTargetFile();
    const found = analysis.tests.flatMap((site) =>
      site.guards.map((guard) => ({
        guardMs: guard.valueMs,
        budgetMs: site.budgetMs,
        coherent: guard.valueMs < site.budgetMs,
      })),
    );
    expect(found.length).toBe(analysis.totalGuardCalls);
    expect(found.every((pair) => pair.coherent)).toBe(true);
  });
});

// --------------------------------------------------------------------------
// THE CHECK'S OWN CATCHING POWER, demonstrated rather than asserted.
//
// The three bad values below are not invented: the first two are the real
// historical guards from this file's own history (ticket 340ed9b removed
// them), and the third is the synthetic value `b4c254d`'s review named as
// still compiling after `timeoutMs` became required. A check whose failure
// path is never exercised is indistinguishable from one that cannot fail.
// --------------------------------------------------------------------------

const FRAGMENT_PREAMBLE = `
    const SHORT_TIMEOUT_MS = 600;
    const TRUNCATED_UPLOAD_RESPONSE_TIMEOUT_MS = 3_000;
    const timeout = 2_000;
    function readOneResponse(s: unknown, b: unknown, timeoutMs: number): Promise<unknown> {
      return Promise.resolve([s, b, timeoutMs]);
    }`;

function fragment(body: string): string {
  return `${FRAGMENT_PREAMBLE}
    describe("block", () => {
${body}
    });
  `;
}

/**
 * Same, but the SUITE call is the thing under test: `%BODY%` is replaced by
 * the suite function, so the describe's own arguments can be varied around it.
 */
function suiteFragment(suiteCall: string, body: string): string {
  return `${FRAGMENT_PREAMBLE}
    ${suiteCall.replace("%BODY%", `() => {\n${body}\n    }`)}
  `;
}

describe("the coherence check itself fails on an incoherent pair", () => {
  const cases = [
    {
      label: "the real historical SHORT_TIMEOUT_MS * 10 (6,000ms) against a default 5,000ms budget",
      body: `      it("answers 408 and stops waiting", async () => {
        await readOneResponse(socket, buffered, SHORT_TIMEOUT_MS * 10);
      });`,
      expectedGuardMs: 6_000,
    },
    {
      label:
        "the real historical SHORT_TIMEOUT_MS * 20 (12,000ms) against a default 5,000ms budget",
      body: `      it("does not cancel a request whose body already arrived", async () => {
        await readOneResponse(socket, buffered, SHORT_TIMEOUT_MS * 20);
      });`,
      expectedGuardMs: 12_000,
    },
    {
      label: "the synthetic 60_000 that b4c254d's required parameter still accepts",
      body: `      it("answers 400 truncated_upload", async () => {
        await readOneResponse(socket, buffered, 60_000);
      });`,
      expectedGuardMs: 60_000,
    },
  ];

  for (const badCase of cases) {
    it(`catches ${badCase.label}`, () => {
      const analysis = analyze("fragment.ts", fragment(badCase.body), 5_000);
      expect(analysis.instrumentFailures).toEqual([]);
      const problems = perCallIncoherences(analysis);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(`${badCase.expectedGuardMs}ms is not under the 5000ms budget`);
      expect(problems[0]).toContain("can never fire");
    });
  }

  it("accepts the same guard once the budget is raised above it", () => {
    // The pair, not the guard, is what is wrong: 12,000ms is coherent under
    // the 15,000ms budget 340ed9b raised this test to, and that is exactly
    // the shape the real file has today.
    const analysis = analyze(
      "fragment.ts",
      fragment(`      it("does not cancel a request whose body already arrived", async () => {
        await readOneResponse(socket, buffered, SHORT_TIMEOUT_MS * 20);
      }, SHORT_TIMEOUT_MS * 25);`),
      5_000,
    );
    expect(analysis.instrumentFailures).toEqual([]);
    expect(perCallIncoherences(analysis)).toEqual([]);
    expect(analysis.tests[0].budgetMs).toBe(15_000);
  });

  it("catches a guard equal to its budget, which also cannot be relied on to fire first", () => {
    const analysis = analyze(
      "fragment.ts",
      fragment(`      it("equal", async () => {
        await readOneResponse(socket, buffered, 5_000);
      });`),
      5_000,
    );
    expect(perCallIncoherences(analysis)).toHaveLength(1);
  });

  it("catches two sequential guards that overcommit one budget", () => {
    const analysis = analyze(
      "fragment.ts",
      fragment(`      it("sequential", async () => {
        await readOneResponse(socket, buffered, TRUNCATED_UPLOAD_RESPONSE_TIMEOUT_MS);
        await readOneResponse(socket, buffered, TRUNCATED_UPLOAD_RESPONSE_TIMEOUT_MS);
      });`),
      5_000,
    );
    expect(perCallIncoherences(analysis)).toEqual([]);
    expect(sequentialOvercommits(analysis)).toEqual([
      { testName: "sequential", guardsMs: [3_000, 3_000], budgetMs: 5_000 },
    ]);
  });

  it("fails rather than skips when a guard expression cannot be resolved", () => {
    const analysis = analyze(
      "fragment.ts",
      fragment(`      it("opaque", async () => {
        await readOneResponse(socket, buffered, pickATimeout());
      });`),
      5_000,
    );
    expect(analysis.instrumentFailures).toHaveLength(1);
    expect(analysis.instrumentFailures[0]).toContain("cannot resolve the guard expression");
  });

  it("fails rather than skips when a guard sits outside any test", () => {
    const analysis = analyze(
      "fragment.ts",
      fragment(`      beforeEach(async () => {
        await readOneResponse(socket, buffered, 1_000);
      });`),
      5_000,
    );
    expect(analysis.instrumentFailures).toHaveLength(1);
    expect(analysis.instrumentFailures[0]).toContain("no enclosing budget");
  });

  it("fails rather than skips when the test budget cannot be resolved", () => {
    const analysis = analyze(
      "fragment.ts",
      fragment(`      it("opaque budget", async () => {
        await readOneResponse(socket, buffered, 1_000);
      }, budgetFromSomewhere());`),
      5_000,
    );
    expect(analysis.instrumentFailures).toHaveLength(1);
    expect(analysis.instrumentFailures[0]).toContain("cannot resolve the test budget");
  });

  it("fails rather than skips on a test form it does not understand", () => {
    const analysis = analyze(
      "fragment.ts",
      fragment(`      it.each([1, 2])("templated %i", async () => {
        await readOneResponse(socket, buffered, 60_000);
      });`),
      5_000,
    );
    expect(analysis.instrumentFailures.length).toBeGreaterThan(0);
    expect(analysis.instrumentFailures.join("\n")).toContain("does not understand");
  });

  it("reads the object form of a declared budget", () => {
    const analysis = analyze(
      "fragment.ts",
      fragment(`      it("object budget", { timeout: 15_000 }, async () => {
        await readOneResponse(socket, buffered, 12_000);
      });`),
      5_000,
    );
    expect(analysis.instrumentFailures).toEqual([]);
    expect(analysis.tests[0].budgetMs).toBe(15_000);
    expect(perCallIncoherences(analysis)).toEqual([]);
  });

  // ------------------------------------------------------------------------
  // THE TWO FORMS f8913e0's REVIEW FOUND READ WRONGLY, and the rest of the
  // budget surface around them. Each case below is the review's own mutant:
  // before the fix the first produced a confident FALSE diagnosis and the
  // third and fourth passed over a genuinely incoherent pair.
  // ------------------------------------------------------------------------

  it("reads a budget declared on the enclosing describe, object form", () => {
    // The review's false-diagnosis mutant: the budget hoisted to the suite and
    // dropped from the `it`. Read as the package default this reported a
    // 12,000ms guard as unable to ever fire against 5,000ms. The real budget
    // is 20,000ms and the pair is coherent.
    const analysis = analyze(
      "fragment.ts",
      suiteFragment(
        'describe("a request that never finishes arriving", { timeout: 20_000 }, %BODY%);',
        `      it("does not cancel a request whose body already arrived", async () => {
        await readOneResponse(socket, buffered, SHORT_TIMEOUT_MS * 20);
      });`,
      ),
      5_000,
    );
    expect(analysis.instrumentFailures).toEqual([]);
    expect(analysis.tests[0].budgetMs).toBe(20_000);
    expect(analysis.tests[0].budgetSource).toContain("enclosing");
    expect(perCallIncoherences(analysis)).toEqual([]);
  });

  it("reads a budget declared on the enclosing describe, positional form", () => {
    // `describe(name, fn, N)` binds every test inside too -- probed, not
    // assumed. This is the review's silent-pass mutant: a 2,400ms guard over a
    // real 2,000ms budget, which used to be 15 green.
    const analysis = analyze(
      "fragment.ts",
      suiteFragment(
        'describe("block", %BODY%, 2_000);',
        `      it("answers 408 and stops waiting", async () => {
        await readOneResponse(socket, buffered, SHORT_TIMEOUT_MS * 4);
      });`,
      ),
      5_000,
    );
    expect(analysis.instrumentFailures).toEqual([]);
    expect(analysis.tests[0].budgetMs).toBe(2_000);
    const problems = perCallIncoherences(analysis);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("2400ms is not under the 2000ms budget");
  });

  it("lets an inner it's own budget override the enclosing describe's", () => {
    const analysis = analyze(
      "fragment.ts",
      suiteFragment(
        'describe("block", { timeout: 20_000 }, %BODY%);',
        `      it("tightened to 1s", async () => {
        await readOneResponse(socket, buffered, 2_000);
      }, 1_000);
      it("inherits the suite's 20s", async () => {
        await readOneResponse(socket, buffered, 12_000);
      });`,
      ),
      5_000,
    );
    expect(analysis.instrumentFailures).toEqual([]);
    expect(analysis.tests[0].budgetMs).toBe(1_000);
    expect(analysis.tests[1].budgetMs).toBe(20_000);
    const problems = perCallIncoherences(analysis);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("not under the 1000ms budget");
  });

  it("resolves the object shorthand a named const makes natural", () => {
    // `const timeout = 2_000; it(..., { timeout }, ...)`. The review's F2
    // mutant: read as "no budget declared" this was 15 green over two
    // 3,000ms guards that vitest gives 2,000ms to finish in.
    const analysis = analyze(
      "fragment.ts",
      fragment(`      it("leaves the keep-alive connection usable", { timeout }, async () => {
        await readOneResponse(socket, buffered, TRUNCATED_UPLOAD_RESPONSE_TIMEOUT_MS);
        await readOneResponse(socket, buffered, TRUNCATED_UPLOAD_RESPONSE_TIMEOUT_MS);
      });`),
      5_000,
    );
    expect(analysis.instrumentFailures).toEqual([]);
    expect(analysis.tests[0].budgetMs).toBe(2_000);
    expect(perCallIncoherences(analysis)).toHaveLength(2);
  });

  it("reads a string-keyed timeout", () => {
    const analysis = analyze(
      "fragment.ts",
      fragment(`      it("string key", { "timeout": 2_000 }, async () => {
        await readOneResponse(socket, buffered, 3_000);
      });`),
      5_000,
    );
    expect(analysis.instrumentFailures).toEqual([]);
    expect(analysis.tests[0].budgetMs).toBe(2_000);
    expect(perCallIncoherences(analysis)).toHaveLength(1);
  });

  it("fails rather than skips on a spread in an options object", () => {
    const analysis = analyze(
      "fragment.ts",
      fragment(`      it("spread", { ...opts }, async () => {
        await readOneResponse(socket, buffered, 3_000);
      });`),
      5_000,
    );
    expect(analysis.instrumentFailures).toHaveLength(1);
    expect(analysis.instrumentFailures[0]).toContain("cannot name statically");
  });

  it("fails rather than skips on a computed key in an options object", () => {
    const analysis = analyze(
      "fragment.ts",
      fragment(`      it("computed", { ["timeout"]: 2_000 }, async () => {
        await readOneResponse(socket, buffered, 3_000);
      });`),
      5_000,
    );
    expect(analysis.instrumentFailures).toHaveLength(1);
    expect(analysis.instrumentFailures[0]).toContain("cannot name statically");
  });

  it("fails rather than skips on a suite form it does not understand", () => {
    const analysis = analyze(
      "fragment.ts",
      suiteFragment(
        'describe.each([1, 2])("block %i", %BODY%);',
        `      it("inside a templated suite", async () => {
        await readOneResponse(socket, buffered, 1_000);
      });`,
      ),
      5_000,
    );
    expect(analysis.instrumentFailures.length).toBeGreaterThan(0);
    expect(analysis.instrumentFailures.join("\n")).toContain(
      "suite form this check does not understand",
    );
  });

  it("fails rather than skips when the enclosing suite's budget cannot be resolved", () => {
    const analysis = analyze(
      "fragment.ts",
      suiteFragment(
        'describe("block", %BODY%, budgetFromSomewhere());',
        `      it("inherits an unreadable budget", async () => {
        await readOneResponse(socket, buffered, 1_000);
      });`,
      ),
      5_000,
    );
    expect(analysis.instrumentFailures).toHaveLength(1);
    expect(analysis.instrumentFailures[0]).toContain("cannot resolve the test budget");
  });
});
