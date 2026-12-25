import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { mergeDotenvOverAmbient } from "../scripts/dev-env.js";

// Same path math as apps/api/scripts/dev.ts's envPath: this file lives at
// apps/api/test/, three levels under the repo root.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const REPO_ROOT_ENV_EXAMPLE = path.join(REPO_ROOT, ".env.example");
// The live, gitignored .env -- present on a real dev machine/container,
// absent in CI and a fresh clone. See the describe block below: this is
// the only way a committed guard ever reaches the file that actually
// broke in ticket 9627a52 (the live .env, not .env.example).
const REPO_ROOT_DOTENV = path.join(REPO_ROOT, ".env");

// Ticket 75235c3: found live that an already-exported ambient value for
// ANTHROPIC_API_KEY/USAJOBS_API_KEY/USAJOBS_USER_AGENT/POSTGRES_HOST wins
// over a correct .env on every dev-server restart, silently, because
// neither Node's --env-file flag nor any standard dotenv loader ever
// overrides an already-set process.env entry. These tests exercise the
// pure merge function apps/api/scripts/dev.ts uses to invert that: .env
// wins, not the ambient shell.
describe("mergeDotenvOverAmbient", () => {
  it("overrides a stale ambient value with .env's value for the same key", () => {
    const ambient = { ANTHROPIC_API_KEY: "sk-ant-STALE-from-some-earlier-session" };
    const { env, overriddenKeys } = mergeDotenvOverAmbient(
      "ANTHROPIC_API_KEY=sk-ant-REAL-value\n",
      ambient,
    );

    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-REAL-value");
    expect(overriddenKeys).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("overrides an ambient value that was blanked out, not just a differing non-empty one", () => {
    // Matches the exact incident: USAJOBS_API_KEY/USAJOBS_USER_AGENT were
    // ambient-set to "" while .env had the real values.
    const ambient = { USAJOBS_API_KEY: "", USAJOBS_USER_AGENT: "" };
    const { env, overriddenKeys } = mergeDotenvOverAmbient(
      "USAJOBS_API_KEY=real-key\nUSAJOBS_USER_AGENT=someone@example.com\n",
      ambient,
    );

    expect(env.USAJOBS_API_KEY).toBe("real-key");
    expect(env.USAJOBS_USER_AGENT).toBe("someone@example.com");
    expect(overriddenKeys.sort()).toEqual(["USAJOBS_API_KEY", "USAJOBS_USER_AGENT"]);
  });

  it("overrides a wrong-but-non-blank ambient value, e.g. POSTGRES_HOST", () => {
    const ambient = { POSTGRES_HOST: "postgres" };
    const { env, overriddenKeys } = mergeDotenvOverAmbient("POSTGRES_HOST=localhost\n", ambient);

    expect(env.POSTGRES_HOST).toBe("localhost");
    expect(overriddenKeys).toEqual(["POSTGRES_HOST"]);
  });

  it("does not report an override when the ambient value already agrees with .env", () => {
    const ambient = { POSTGRES_HOST: "localhost" };
    const { env, overriddenKeys } = mergeDotenvOverAmbient("POSTGRES_HOST=localhost\n", ambient);

    expect(env.POSTGRES_HOST).toBe("localhost");
    expect(overriddenKeys).toEqual([]);
  });

  it("the committed .env.example does not pin POSTGRES_HOST/POSTGRES_PORT, and merging its real contents leaves an ambient POSTGRES_HOST=postgres intact (ticket 86d8cc7)", () => {
    // Regression guard for ticket 86d8cc7. The previous version of this
    // test only called mergeDotenvOverAmbient with a hand-written dotenv
    // string that never mentioned POSTGRES_HOST -- true by construction,
    // so it could not fail no matter what .env.example actually said, and
    // it would have stayed green even with the bug's own line
    // (POSTGRES_HOST=localhost) still committed. This version reads the
    // REAL, committed .env.example off disk and merges ITS content, so a
    // regression (re-adding POSTGRES_HOST=localhost/POSTGRES_PORT=5432 to
    // the file) makes this fail for real.
    //
    // Verified to fail on the pre-fix tree: `git show main:.env.example`
    // at this ticket's parent commit contains the uncommented
    // "POSTGRES_HOST=localhost" / "POSTGRES_PORT=5432" lines this ticket
    // removed -- parseEnv on that content defines POSTGRES_HOST, which
    // fails the first assertion below, and merging it over
    // {POSTGRES_HOST: "postgres"} overrides it to "localhost", which fails
    // the second and third.
    const dotenvFileContents = readFileSync(REPO_ROOT_ENV_EXAMPLE, "utf8");
    const fileValues = parseEnv(dotenvFileContents);

    expect(fileValues.POSTGRES_HOST).toBeUndefined();
    expect(fileValues.POSTGRES_PORT).toBeUndefined();

    const ambient = { POSTGRES_HOST: "postgres" };
    const { env, overriddenKeys } = mergeDotenvOverAmbient(dotenvFileContents, ambient);

    expect(env.POSTGRES_HOST).toBe("postgres");
    expect(overriddenKeys).not.toContain("POSTGRES_HOST");
    expect(overriddenKeys).not.toContain("POSTGRES_PORT");
  });

  it("leaves a key genuinely absent from .env untouched, preserving the app's own default", () => {
    // Regression guard (ticket 75235c3 acceptance criteria): a var that
    // .env simply never mentions must NOT be forced to "" or any other
    // value by this merge -- createAnthropicClientFromEnv's null/disabled
    // fallback only fires when ANTHROPIC_API_KEY is truly unset, not
    // merely blank.
    const ambient = { SOME_UNRELATED_VAR: "whatever-was-already-there" };
    const { env, overriddenKeys } = mergeDotenvOverAmbient("POSTGRES_HOST=localhost\n", ambient);

    expect(env.SOME_UNRELATED_VAR).toBe("whatever-was-already-there");
    expect(overriddenKeys).toEqual([]);
  });

  it("leaves ANTHROPIC_API_KEY unset when it is genuinely absent from both .env and ambient", () => {
    const ambient: NodeJS.ProcessEnv = {};
    const { env, overriddenKeys } = mergeDotenvOverAmbient("POSTGRES_HOST=localhost\n", ambient);

    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(overriddenKeys).toEqual([]);
  });

  it("adds a key present only in .env, with nothing ambient to override", () => {
    const { env, overriddenKeys } = mergeDotenvOverAmbient("NEW_VAR=from-dotenv\n", {});

    expect(env.NEW_VAR).toBe("from-dotenv");
    expect(overriddenKeys).toEqual([]);
  });

  it("handles comments and quoted values the way a real .env file uses them", () => {
    const ambient = { ANTHROPIC_API_KEY: "stale" };
    const dotenv = [
      "# a comment",
      'ANTHROPIC_API_KEY="real value with spaces"',
      "",
      "POSTGRES_HOST=localhost",
    ].join("\n");

    const { env, overriddenKeys } = mergeDotenvOverAmbient(dotenv, ambient);

    expect(env.ANTHROPIC_API_KEY).toBe("real value with spaces");
    expect(env.POSTGRES_HOST).toBe("localhost");
    expect(overriddenKeys).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("does not mutate the ambient env object it was given", () => {
    const ambient = { POSTGRES_HOST: "postgres" };
    mergeDotenvOverAmbient("POSTGRES_HOST=localhost\n", ambient);

    expect(ambient.POSTGRES_HOST).toBe("postgres");
  });
});

// Ticket 9627a52: an unquoted value containing a shell metacharacter --
// the live .env's `MAGIC_LINK_FROM_EMAIL=Friendly Job Finder <email>` --
// makes a POSIX shell parse `<` as an input redirect and abort the ENTIRE
// source with a syntax error. up.sh (gitignored, not in this repo),
// Nicole's container recovery script, sources .env exactly that way:
// `set -a; . /workspace/.env 2>/dev/null; set +a`, with stderr discarded,
// so that abort is silent.
//
// Two independent checks guard against this, combined in
// assertDotenvFileIsShellSafe below:
//   1. findUnsafeDotenvAssignments: parses the raw lines (never executes
//      anything) and flags a value that isn't a single, fully-quoted
//      token and contains a shell-significant character.
//   2. passesPosixShellSyntaxCheck: runs `sh -n` (syntax check only, never
//      sources/executes) against the file, which catches `export`-form
//      and unterminated-quote breakage that is syntactically invalid
//      shell but can still look like a fine KEY=VALUE line.
// Neither check alone is sufficient: `sh -n` is syntax-only, so it passes
// `BAD=foo bar` (two words -- valid shell, "bar" just runs as a command
// with BAD=foo prefixed, silently losing the assignment) and
// `BAD="foo" >file "bar"` (valid shell, redirects to a file and drops the
// assignment); the parser alone cannot see a broken `export`/unterminated
// quote without executing it. Parsing never runs anything, so it cannot
// hang and cannot have a side effect; `sh -n` never sources or runs
// either, by construction (see passesPosixShellSyntaxCheck below).
const SHELL_METACHARACTERS = /[ \t|&;()<>`$\\#'"]/;

// POSIX sh backslash-escaping inside double quotes: a backslash keeps its
// special meaning only immediately before $, `, ", \, or a newline, and
// that pair is consumed together -- the second character becomes literal.
// So whether some $/backtick/" at a given position is still "live" (able
// to expand or terminate) depends on the PARITY of the consecutive
// backslash run immediately before it: each adjacent pair of backslashes
// consumes itself (one literal backslash survives) and only a leftover,
// UNpaired backslash at the end of the run escapes the character that
// follows. A one-character lookbehind gets this wrong for any run longer
// than one: `\$` (one backslash, odd) IS escaped -- verified
// `sh -c 'echo "\$(id)"'` prints the literal text, never runs `id` -- but
// `\\$` (two backslashes, even) is NOT escaped -- verified
// `sh -c 'echo "\\$(id)"'` runs `id`. The previous
// `DOUBLE_QUOTE_STILL_EXPANDS = /(?<!\\)[`$]/` only ever looked one
// character back, so it misjudged every even-length run as escaped. This
// was the second review's blocking finding F1:
// `PAYLOAD="\\$(touch /tmp/pwned_by_dotenv)"` passed the guard and
// executed `touch` on `. .env` -- the lookbehind saw the backslash
// directly before `$` and called it escaped, when an even run in front of
// it means it isn't.
function precedingBackslashRunIsOdd(text: string, index: number): boolean {
  let run = 0;
  let k = index - 1;
  while (k >= 0 && text[k] === "\\") {
    run++;
    k--;
  }
  return run % 2 === 1;
}

// Inside POSIX double quotes, `$...`/backticks still expand (command and
// parameter substitution) unless escaped by an odd backslash run (see
// precedingBackslashRunIsOdd above); only single quotes are fully
// literal. So `MAGIC="hi $(id -u)"` is a single quoted token but is NOT
// safe -- sh still runs `id -u`.
function hasLiveDollarOrBacktick(text: string): boolean {
  for (let j = 0; j < text.length; j++) {
    if ((text[j] === "$" || text[j] === "`") && !precedingBackslashRunIsOdd(text, j)) {
      return true;
    }
  }
  return false;
}

// Returns the quoted content if `value` is EXACTLY one token wrapped in
// `quoteChar`, where the closing quote is either the last character of
// `value` OR followed only by a trailing inline comment -- sh and
// node:util's parseEnv agree that whitespace + `#` after a closed quote
// drops the remainder of the line as a comment, so content there is never
// evaluated (ticket e154e01, item A; found in review round 3 of 9627a52 as
// follow-up A). Any OTHER trailing content after the close (a bare `b"`,
// a redirect, a live `$(...)`) still returns null: that's the fix for the
// previous version's whitelist, which only checked that the first and last
// characters matched: `"a"b"` and `"foo" >file "bar"` both start and end
// with `"` while containing real unquoted shell syntax in between: the
// first is an unterminated-quote syntax error, the second redirects to a
// file and loses the assignment. Returns null for anything else, so the
// caller falls through to the plain metacharacter scan over the whole
// value.
//
// KNOWN OVER-FLAG, not a regression and not fixed here: a trailing comment
// containing an ODD number of the value's own quote character --
// `K='a' # it's fine` -- is STILL flagged, even though dash is perfectly
// happy with it (verified: `env -i sh -c 'set -a; . file; set +a'` resolves
// K to exactly "a", exit 0). Cause is upstream of this function: the
// multi-line consumption loop in findUnsafeDotenvAssignments counts every
// `'`/`"` in the raw line textually, including ones inside what will later
// be recognised as a comment, so the lone apostrophe in "it's" makes the
// count odd and the loop (wrongly) treats the value as unclosed and starts
// swallowing subsequent lines -- after which this function's `$`-anchored
// `trailing` regex can no longer match, since the swallowed text contains
// an embedded `\n` that `.` does not cross. Main has the same behaviour
// today for the pre-existing (unquoted/space) comment case, so this is
// over-flagging only, never a bypass -- but it is a real, easy-to-hit
// false positive ("# don't do X" is exactly the comment a developer
// writes), worth knowing about even though fixing the quote-counting to be
// comment-aware is out of scope for this ticket.
function matchFullyQuotedToken(value: string, quoteChar: '"' | "'"): string | null {
  if (value.length < 2 || value[0] !== quoteChar) {
    return null;
  }
  for (let j = 1; j < value.length; j++) {
    // Only double quotes honour backslash-escaping in POSIX sh -- inside
    // single quotes a backslash is a literal character, never an escape.
    if (quoteChar === '"' && value[j] === "\\") {
      j++;
      continue;
    }
    if (value[j] === quoteChar) {
      const trailing = value.slice(j + 1);
      if (trailing === "" || /^[ \t]#.*$/.test(trailing)) {
        return value.slice(1, j);
      }
      return null;
    }
  }
  return null; // opened but never closed
}

function isSafeDotenvValue(rawValue: string): boolean {
  // A trailing \r (Windows-side checkout) or trailing space/tab is
  // insignificant to both sh and node:util's parseEnv -- verified:
  // parseEnv("GOOD=value \n") and parseEnv("GOOD=value\r\n") both resolve
  // to {GOOD: "value"}, and `sh -n` accepts both. Only strip it from the
  // END: a leading/internal space is still the real "two words"
  // metacharacter case.
  const value = rawValue.replace(/[ \t\r]+$/, "");
  if (value === "") {
    return true;
  }

  const singleQuoted = matchFullyQuotedToken(value, "'");
  if (singleQuoted !== null) {
    return true; // POSIX single quotes are fully literal; nothing expands
  }

  const doubleQuoted = matchFullyQuotedToken(value, '"');
  if (doubleQuoted !== null) {
    return !hasLiveDollarOrBacktick(doubleQuoted);
  }

  return !SHELL_METACHARACTERS.test(stripTrailingUnquotedComment(value));
}

// `#` starts a real POSIX-sh comment only when it begins a new word --
// i.e. immediately after whitespace (sh tokenizes on whitespace; `#`
// glued onto a preceding non-space character is just part of that word,
// not a comment opener). node:util's parseEnv agrees: `K=value # comment`
// resolves to "value" under both, so flagging it is a false positive (the
// second review's F5) -- by the standard this guard already uses
// elsewhere, `#` should only stay flagged where sh and parseEnv actually
// disagree, which is the glued case (`abc#def`): there sh keeps the
// literal `#` as part of one word while parseEnv still treats it as a
// comment opener. Only strip a comment preceded by whitespace; a glued
// `#` is left in place for SHELL_METACHARACTERS to catch, and a value
// that is ALSO multiple real words before the comment (`foo bar #
// comment`) still has its internal space left in place too, so the
// genuine assignment-loss hazard (`BAD=foo bar`) stays flagged exactly as
// before.
function stripTrailingUnquotedComment(value: string): string {
  const match = /[ \t]#.*$/.exec(value);
  return match ? value.slice(0, match.index) : value;
}

interface UnsafeDotenvAssignment {
  key: string;
  line: number;
}

// Counts only the `"` characters that are REAL (live) delimiters -- not
// escaped by an odd-length backslash run immediately before them -- using
// the exact same parity rule as hasLiveDollarOrBacktick above, so the two
// helpers can never again disagree about what a backslash means. That
// disagreement was the second review's F3: the previous version treated
// ANY single preceding backslash as escaping the quote, so
// `WINDOWS_SHARE="C:\\data\\"` -- properly closed, `\\` being one
// escaped-literal-backslash pair -- was miscounted as ending on an
// unterminated (odd) quote. That both flagged a value sh reads correctly
// AND, because the resulting `i = endLine` then pointed past the wrong
// line, silently swallowed whatever line actually came next into the same
// "value", skipping it entirely rather than checking it.
function unescapedDoubleQuoteCount(text: string): number {
  let count = 0;
  for (let j = 0; j < text.length; j++) {
    if (text[j] === '"' && !precedingBackslashRunIsOdd(text, j)) {
      count++;
    }
  }
  return count;
}

// Nothing is escaped inside single quotes in POSIX sh -- a backslash is a
// literal character there, and (per POSIX) a literal single quote cannot
// appear inside a single-quoted string at all -- so every `'` is a real
// delimiter and no parity logic is needed, unlike the double-quote case
// above.
function unescapedSingleQuoteCount(text: string): number {
  let count = 0;
  for (let j = 0; j < text.length; j++) {
    if (text[j] === "'") {
      count++;
    }
  }
  return count;
}

// Deliberately NOT node:util's parseEnv: parseEnv's job is to resolve a
// value (strip quotes, interpret escapes), which is exactly the
// information this check needs to see RAW -- a value is safe only because
// of its unresolved quoting, so unquoting it first would throw away the
// one thing being verified. This scans the file's own raw lines instead,
// which is also what lets it report a line number.
//
// Accepts `export KEY=value` and indented `  KEY=value` as real config
// lines, matching node:util's parseEnv -- the previous anchored
// `^KEY=value$` regex skipped both, which is exactly how this ticket's
// own incident (`export MAGIC_LINK_FROM_EMAIL=Friendly Job Finder
// <a@b.com>`) would have passed with zero findings.
const ASSIGNMENT_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

function findUnsafeDotenvAssignments(dotenvFileContents: string): UnsafeDotenvAssignment[] {
  const unsafe: UnsafeDotenvAssignment[] = [];
  const lines = dotenvFileContents.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }

    const match = ASSIGNMENT_LINE.exec(line);
    if (!match) {
      continue; // not a KEY=VALUE line (e.g. a bare `export FOO` with no `=`)
    }

    const [, key, firstLineValue] = match;
    let rawValue = firstLineValue;
    let endLine = i;

    // A value that opens a quote -- single OR double -- without closing
    // it on the same physical line is a multi-line value: a PEM key, a
    // JSON blob, both of which both sh and parseEnv read as one value
    // spanning lines. Keep consuming lines until the matching quote count
    // is even again (or the file ends), instead of judging line 1 in
    // isolation, which used to false-positive: a lone opening quote fails
    // matchFullyQuotedToken on that line alone.
    //
    // This used to only trigger for double quotes (`startsWith('"')`).
    // The second review's F2/F4: a single-quoted multi-line value --
    // actually the SIMPLER, more realistic case for a secret, since
    // nothing inside single quotes needs escaping at all -- fell through
    // unconsumed. Its lone, never-closed `'` on line 1 was then itself
    // flagged as an unsafe metacharacter (F2), and because it was never
    // "consumed", its continuation lines (e.g. a private-key body line
    // that happens to contain `=` and so matches ASSIGNMENT_LINE on its
    // own) got scanned individually as if each were its own KEY=VALUE
    // line, reporting a key name that was really a line of secret body
    // content (F4).
    //
    // Structural guarantee against F4, FOR A VALUE QUOTED WITH A SINGLE
    // QUOTE KIND (the realistic shape -- a secret is opened with one quote
    // character, not both ' and " on the same line): `key`/`match` above
    // are captured ONLY from line `i`, the line ASSIGNMENT_LINE matched.
    // The loop below only ever grows `endLine` forward and the outer `for`
    // jumps straight to `i = endLine` afterwards, so lines i+1..endLine are
    // never run through ASSIGNMENT_LINE on their own -- a reported key
    // cannot come from a continuation line. That guarantee now holds for
    // both quote kinds taken separately, not just double quotes, because
    // the trigger condition below covers both.
    //
    // It does NOT hold in general for a single line that MIXES both quote
    // kinds: openingQuote/quoteCount above track only the one quote
    // character the value opened with, so a line combining `'` and `"` can
    // desynchronise that count from dash's real quoting state (a
    // counterexample was constructed in round 3 of 9627a52's review, filed
    // as follow-up B). Harmless in practice: the opening line is flagged
    // anyway, and even when a continuation line DOES independently match
    // ^[A-Za-z_]\w*= -- a base64 PEM/JWT body line like `AAAA=` or
    // `abcdefABCDEF0123=` matches that pattern fine, `+`/`/` are not
    // required -- its remainder can never be judged unsafe, because the
    // base64 alphabet (A-Za-z0-9+/=) contains no character in
    // SHELL_METACHARACTERS at all. So a mis-scanned continuation line is
    // never reported as a finding either, even though it can be scanned.
    const openingQuote: '"' | "'" | null =
      rawValue[0] === '"' ? '"' : rawValue[0] === "'" ? "'" : null;
    const quoteCount = (text: string): number =>
      openingQuote === '"' ? unescapedDoubleQuoteCount(text) : unescapedSingleQuoteCount(text);

    if (openingQuote !== null && quoteCount(rawValue) % 2 !== 0) {
      while (endLine + 1 < lines.length && quoteCount(rawValue) % 2 !== 0) {
        endLine++;
        rawValue += `\n${lines[endLine]}`;
      }
    }

    if (!isSafeDotenvValue(rawValue)) {
      unsafe.push({ key, line: i + 1 });
    }
    i = endLine;
  }

  return unsafe;
}

const SH_SYNTAX_CHECK_TIMEOUT_MS = 5_000;

// Second, independent check: `sh -n <file>` parses the file for syntax
// errors WITHOUT executing it -- verified by hand, `MAGIC=hi $(touch
// /tmp/probe)` against `sh -n` leaves no file on disk. No `set -a`, no
// sourcing, no `.` -- just `-n`. Wrapped in a timeout so a pathological
// input can never hang the suite (this repo's vitest config disables
// file parallelism, so one hang would stall every test behind it); since
// `-n` never executes, nothing it's given can actually trigger that
// timeout, but the guard costs nothing to keep.
//
// The content is written to a throwaway temp file (removed in `finally`
// either way) rather than requiring a real file on disk, so this same
// check is unit-testable against arbitrary strings below, not just
// against .env/.env.example's real paths.
//
// "ok": `sh -n` ran and reported no syntax error. "syntax-error": `sh -n`
// ran and exited nonzero -- a genuine syntax problem in the file.
// "unavailable": `sh` never ran a real check at all -- either it isn't on
// PATH (ENOENT) or the timeout fired before it finished -- which is NOT
// evidence of a syntax error and must not be reported as one (second
// review's F6: the previous bare `catch` folded all three into `false`,
// so a container with no `sh` reported "failed a POSIX shell syntax
// check", which is actively wrong -- the file was never actually
// checked).
type ShellSyntaxCheckResult = "ok" | "syntax-error" | "unavailable";

function passesPosixShellSyntaxCheck(
  dotenvFileContents: string,
  options: { env?: NodeJS.ProcessEnv } = {},
): ShellSyntaxCheckResult {
  const dir = mkdtempSync(path.join(tmpdir(), "dotenv-shell-check-"));
  const file = path.join(dir, "check.env");
  try {
    writeFileSync(file, dotenvFileContents, "utf8");
    execFileSync("sh", ["-n", file], {
      timeout: SH_SYNTAX_CHECK_TIMEOUT_MS,
      stdio: "ignore",
      ...(options.env ? { env: options.env } : {}),
    });
    return "ok";
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException & { killed?: boolean };
    if (nodeErr?.code === "ENOENT" || nodeErr?.killed) {
      return "unavailable";
    }
    return "syntax-error";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// NEVER include `rawValue`/the matched value, or `sh -n`'s stderr, in
// this message -- only the key name and line number. .env can (and did)
// hold secrets, and a shell syntax-error message can echo the offending
// source line back, so this never surfaces either.
function assertDotenvFileIsShellSafe(filePath: string, dotenvFileContents: string): void {
  const unsafe = findUnsafeDotenvAssignments(dotenvFileContents);
  if (unsafe.length > 0) {
    const detail = unsafe.map((u) => `${u.key} (${filePath}:${u.line})`).join(", ");
    throw new Error(
      `Unquoted value(s) containing shell-significant characters -- quote the value or remove the metacharacter(s): ${detail}`,
    );
  }

  const shellCheck = passesPosixShellSyntaxCheck(dotenvFileContents);
  if (shellCheck === "syntax-error") {
    throw new Error(
      `${filePath} failed a POSIX shell syntax check ('sh -n') -- some line cannot be sourced without aborting the rest of the file (e.g. an 'export'-prefixed or indented assignment with a metacharacter, or an unterminated quote). Run 'sh -n' on the file locally to see exactly where; the diagnostic is not reproduced here because it can echo the offending source line.`,
    );
  }
  if (shellCheck === "unavailable") {
    throw new Error(
      `Could not run a POSIX shell syntax check ('sh -n') against ${filePath}: 'sh' was not found on PATH, or the check timed out. This is an environment problem, not evidence that the file has a syntax error -- install/fix 'sh' and re-run.`,
    );
  }
}

describe("dotenv files contain no unquoted shell-metacharacter values (ticket 9627a52)", () => {
  describe("findUnsafeDotenvAssignments (parse only, never executes)", () => {
    it("flags an unquoted value containing a redirect ('>')", () => {
      expect(findUnsafeDotenvAssignments("BAD=report>out\n")).toEqual([{ key: "BAD", line: 1 }]);
    });

    it("flags an unquoted value containing a pipe ('|')", () => {
      expect(findUnsafeDotenvAssignments("BAD=a|b\n")).toEqual([{ key: "BAD", line: 1 }]);
    });

    it("flags an unquoted value containing a command separator (';')", () => {
      expect(findUnsafeDotenvAssignments("BAD=a;b\n")).toEqual([{ key: "BAD", line: 1 }]);
    });

    it("flags an unquoted value containing a background/and ('&')", () => {
      expect(findUnsafeDotenvAssignments("BAD=a&b\n")).toEqual([{ key: "BAD", line: 1 }]);
    });

    it("flags an unquoted value containing backtick command substitution", () => {
      expect(findUnsafeDotenvAssignments("BAD=hello-`id -u`\n")).toEqual([{ key: "BAD", line: 1 }]);
    });

    it("flags an unquoted value containing $(...) command substitution", () => {
      expect(findUnsafeDotenvAssignments("BAD=hello-$(echo hi)\n")).toEqual([
        { key: "BAD", line: 1 },
      ]);
    });

    it("flags an unquoted value containing an input redirect ('<'), the original incident", () => {
      expect(findUnsafeDotenvAssignments("BAD=Friendly Job Finder <nicole@example.com>\n")).toEqual(
        [{ key: "BAD", line: 1 }],
      );
    });

    it("flags an unquoted value containing a plain space, with no other metacharacter", () => {
      expect(findUnsafeDotenvAssignments("BAD=Friendly Job Finder\n")).toEqual([
        { key: "BAD", line: 1 },
      ]);
    });

    it("flags the original incident reproduced with an 'export' prefix (fix 1)", () => {
      // This ticket's own incident, one word different: the anchored
      // `^KEY=value$` regex used to skip this line entirely, reporting
      // zero findings while sh aborts the whole source on it.
      expect(findUnsafeDotenvAssignments("export BAD=Friendly Job Finder <a@b.com>\n")).toEqual([
        { key: "BAD", line: 1 },
      ]);
    });

    it("flags an indented assignment with a metacharacter (fix 1)", () => {
      expect(findUnsafeDotenvAssignments("  BAD=a;b\n")).toEqual([{ key: "BAD", line: 1 }]);
    });

    it('flags a value that only LOOKS fully quoted at its first/last character (\'"a"b"\') (fix 2/3)', () => {
      // The previous whitelist checked only that the first and last
      // characters matched a quote char, so this passed: it is actually
      // an unterminated double-quoted string followed by unquoted `b"`.
      expect(findUnsafeDotenvAssignments('BAD="a"b"\n')).toEqual([{ key: "BAD", line: 1 }]);
    });

    it("flags the single-quote equivalent (\"'a'b'\") (fix 2/3)", () => {
      expect(findUnsafeDotenvAssignments("BAD='a'b'\n")).toEqual([{ key: "BAD", line: 1 }]);
    });

    it('flags a double-quoted value that redirects and loses the assignment (\'"foo" >file "bar"\') (fix 3)', () => {
      expect(findUnsafeDotenvAssignments('BAD="foo" >file "bar"\n')).toEqual([
        { key: "BAD", line: 1 },
      ]);
    });

    it("flags a double-quoted value containing command substitution ('\"$(...)\"') (fix 3)", () => {
      // Double quotes do not stop `$(...)`/backtick expansion in POSIX
      // sh -- only single quotes are fully literal.
      expect(findUnsafeDotenvAssignments('BAD="$(id -u)"\n')).toEqual([{ key: "BAD", line: 1 }]);
    });

    it("reports the correct 1-indexed line number, not just the key", () => {
      const contents = ["# comment", "GOOD=fine", "BAD=a;b", "ALSO_GOOD=ok"].join("\n");
      expect(findUnsafeDotenvAssignments(contents)).toEqual([{ key: "BAD", line: 3 }]);
    });

    it("allows a value wholly wrapped in double quotes, metacharacters included", () => {
      expect(
        findUnsafeDotenvAssignments('GOOD="Friendly Job Finder <nicole@example.com>"\n'),
      ).toEqual([]);
    });

    it("allows a value wholly wrapped in single quotes, metacharacters included", () => {
      expect(findUnsafeDotenvAssignments("GOOD='a;b|c>d'\n")).toEqual([]);
    });

    it("allows an empty value", () => {
      expect(findUnsafeDotenvAssignments("GOOD=\n")).toEqual([]);
    });

    it("allows a value with no shell-significant characters at all", () => {
      expect(findUnsafeDotenvAssignments("GOOD=sk-ant-abc123\n")).toEqual([]);
    });

    it("ignores comment lines and blank lines", () => {
      expect(findUnsafeDotenvAssignments("# BAD=a;b\n\nGOOD=fine\n")).toEqual([]);
    });

    it("keeps flagging '#' inside an unquoted value -- sh and parseEnv genuinely disagree here", () => {
      expect(findUnsafeDotenvAssignments("BAD=abc#def\n")).toEqual([{ key: "BAD", line: 1 }]);
    });

    // Fix 3: false positives the previous SHELL_METACHARACTERS set
    // flagged on values both sh and parseEnv read identically and
    // correctly -- each verified sh-exit-0 above with the right literal
    // value.
    it("allows a Postgres URL with a '?' query string", () => {
      expect(findUnsafeDotenvAssignments("GOOD=postgres://u:p@h/db?sslmode=require\n")).toEqual([]);
    });

    it("allows a value ending in '!' ('!' only expands in interactive bash, not in sh)", () => {
      expect(findUnsafeDotenvAssignments("GOOD=hunter2!\n")).toEqual([]);
    });

    it("allows a value containing a literal '*'", () => {
      expect(findUnsafeDotenvAssignments("GOOD=*.txt\n")).toEqual([]);
    });

    it("allows a value containing a literal '~'", () => {
      expect(findUnsafeDotenvAssignments("GOOD=a~b\n")).toEqual([]);
    });

    it("allows a trailing space with no other metacharacter", () => {
      expect(findUnsafeDotenvAssignments("GOOD=value \n")).toEqual([]);
    });

    it("allows a trailing \\r (Windows-side checkout) with no other metacharacter", () => {
      expect(findUnsafeDotenvAssignments("GOOD=value\r\n")).toEqual([]);
    });

    it("allows a multi-line double-quoted value (e.g. a PEM key or JSON blob)", () => {
      const contents = ['GOOD="-----BEGIN KEY-----', "abc123", '-----END KEY-----"', ""].join("\n");
      expect(findUnsafeDotenvAssignments(contents)).toEqual([]);
    });

    // F2 (second review): a single-quoted multi-line value is the most
    // realistic shape for a secret in a Google-auth app -- nothing inside
    // single quotes needs escaping at all -- and previously false-flagged
    // because the multi-line consumption loop only ever triggered on a
    // leading `"`. Verified this sources correctly in real sh too (see
    // the "sources a single-quoted multi-line PEM-shaped value cleanly"
    // test below).
    it("allows a multi-line SINGLE-quoted value (e.g. a PEM key), not just double-quoted (fix 2)", () => {
      const contents = ["GOOD='-----BEGIN KEY-----", "abc123", "-----END KEY-----'", ""].join("\n");
      expect(findUnsafeDotenvAssignments(contents)).toEqual([]);
    });

    // F4 (second review): when a multi-line value was not consumed, its
    // continuation lines matched ASSIGNMENT_LINE individually and a
    // private-key BODY line was reported as though it were a key name.
    // This single-quoted body line ("MIIFooBAR=...") looks exactly like a
    // KEY=VALUE line in isolation -- the only thing that can stop it from
    // being reported as one is that the multi-line consumption above
    // swallows it as part of GOOD's value before it is ever scanned on
    // its own. Deliberately also makes the overall value unsafe (an
    // unquoted literal `\x`-shaped escape is irrelevant here; the point is
    // the single `BAD` finding), so this proves the guarantee holds even
    // when the multi-line value IS flagged, not only in the clean case
    // above.
    it("never reports a continuation line's content as a key, even when the multi-line value is itself flagged (fix 2/3/4)", () => {
      const contents = [
        'BAD="unterminated and has a $(cmd) substitution inside',
        "MIIFooBAR=this_line_looks_like_its_own_assignment",
        'still unterminated until here"',
      ].join("\n");
      const result = findUnsafeDotenvAssignments(contents);
      expect(result).toEqual([{ key: "BAD", line: 1 }]);
      expect(result.some((u) => u.key === "MIIFooBAR")).toBe(false);
    });

    // F1 (second review, blocking): the backslash logic in
    // hasLiveDollarOrBacktick must use the same odd/even parity as real
    // POSIX sh, not a one-character lookbehind. Verified against actual
    // `sh` (dash) with synthetic payloads, written to and removed from
    // this gitignored worktree, never copied from the real /workspace/.env:
    //   - one backslash before `$` (odd run) IS escaped: `sh -c 'echo
    //     "\$(id)"'` prints the literal text and runs nothing.
    //   - two backslashes before `$` (even run) is NOT escaped: `sh -c
    //     'echo "\\$(id)"'` runs `id`. This is the exact shape of F1's
    //     exploit (`PAYLOAD="\\$(touch /tmp/pwned_by_dotenv)"` passed the
    //     previous guard and executed `touch` on `. .env`); see the
    //     end-to-end proof in the "passesPosixShellSyntaxCheck does not
    //     execute" tests and the manual `. .env` run documented in the
    //     PR/review notes.
    it("allows a double-quoted value with an ODD (one) backslash before '$' -- genuinely escaped, sh runs nothing", () => {
      expect(findUnsafeDotenvAssignments('GOOD="literal \\$(id)"\n')).toEqual([]);
    });

    it("flags a double-quoted value with an EVEN (two) backslashes before '$' -- NOT escaped, sh executes it (fix 1, F1's exploit shape)", () => {
      expect(findUnsafeDotenvAssignments('BAD="\\\\$(touch /tmp/pwned_by_dotenv)"\n')).toEqual([
        { key: "BAD", line: 1 },
      ]);
    });

    it("flags a double-quoted value with an EVEN (two) backslashes before a backtick, by the same parity rule", () => {
      expect(findUnsafeDotenvAssignments('BAD="\\\\`id`"\n')).toEqual([{ key: "BAD", line: 1 }]);
    });

    // e154e01 item C (coverage gap flagged by round 3's reviewer as
    // follow-up C): the two pinned tests above cover backslash runs of 1
    // and 2 only. Runs 3-6 were measured correct in that review but
    // nothing in the suite would catch a regression past run 2. Table-
    // driven over every run 0-6, re-verified directly against real sh
    // (dash) with a filesystem sentinel (`env -i sh -c ". file"`) rather
    // than reasoned about:
    //   - before '$(': parity alone decides it, since there is only ONE
    //     '$' in the payload -- even runs execute (sentinel created,
    //     flagged), odd runs are genuinely escaped (no sentinel, allowed).
    //   - before a backtick: the payload has TWO backticks (`` `id` ``),
    //     and the second is never backslash-preceded, so it is always
    //     live regardless of the first backtick's parity. Measured against
    //     real sh: every run 0-6 is hazardous (even runs execute; odd runs
    //     abort the whole source with "Syntax error: EOF in backquote
    //     substitution"), so the guard must flag all seven, not just the
    //     even ones.
    describe.each([0, 1, 2, 3, 4, 5, 6] as const)(
      "backslash run of length %i before a substitution opener",
      (n) => {
        const backslashes = "\\".repeat(n);
        const dollarIsFlagged = n % 2 === 0;

        it(`'$(' is ${dollarIsFlagged ? "flagged (even run, live '$')" : "allowed (odd run, escaped '$')"}`, () => {
          const expected = dollarIsFlagged ? [{ key: "BAD", line: 1 }] : [];
          expect(findUnsafeDotenvAssignments(`BAD="${backslashes}$(touch S)"\n`)).toEqual(expected);
        });

        it("a backtick is flagged regardless of parity -- hazardous at every run length (the second backtick is never escaped)", () => {
          expect(findUnsafeDotenvAssignments(`BAD="${backslashes}\`id\`"\n`)).toEqual([
            { key: "BAD", line: 1 },
          ]);
        });
      },
    );

    // F3 (second review): a double-quoted value ending in an escaped
    // backslash (`\\` = one literal backslash, a complete escape pair)
    // must count as PROPERLY CLOSED, not as an unterminated quote that
    // swallows the next line. `C:\data\` is exactly how a Windows path
    // would be written as a shell-safe double-quoted .env value.
    it("does not flag a double-quoted value ending in an escaped backslash ('...\\\\\"') and does not swallow the next line (fix 3)", () => {
      const contents = ['WINDOWS_SHARE="C:\\\\data\\\\"', "NEXT=a;b"].join("\n");
      // Previously: miscounted as an odd/unterminated quote, which both
      // flagged WINDOWS_SHARE itself (false positive) AND swallowed the
      // NEXT line into its value, hiding NEXT's own real violation.
      expect(findUnsafeDotenvAssignments(contents)).toEqual([{ key: "NEXT", line: 2 }]);
    });

    // F5 (second review): sh and parseEnv AGREE that `# comment` after
    // whitespace in an otherwise-unquoted value is a dropped comment, so
    // flagging it is a false positive -- inline comments are a common
    // .env idiom. A `#` with no preceding whitespace stays flagged
    // (tested above, "keeps flagging '#' inside an unquoted value").
    it("allows a trailing inline comment on an otherwise-safe unquoted value (fix 5)", () => {
      expect(findUnsafeDotenvAssignments("GOOD=value # comment\n")).toEqual([]);
    });

    it("still flags a genuinely unsafe value even with a trailing inline comment (the comment doesn't hide the hazard)", () => {
      expect(findUnsafeDotenvAssignments("BAD=foo bar # comment\n")).toEqual([
        { key: "BAD", line: 1 },
      ]);
    });

    // e154e01 item A: fix 5 only ever stripped a trailing comment in the
    // FALL-THROUGH (unquoted) branch, because matchFullyQuotedToken
    // required the closing quote to be the value's absolute last
    // character. A QUOTED value with a trailing inline comment was still
    // flagged even though dash and node:util's parseEnv agree exactly on
    // the value -- this is this ticket's own motivating shape, and it
    // red-lined the whole apps/api suite on a developer's machine for the
    // single most natural annotated line in this file. Each of the three
    // shapes below was verified directly against real sh (dash), not
    // reasoned about: `env -i sh -c 'set -a; . file; set +a'` exits 0 and
    // resolves the variable to exactly the string node:util's parseEnv
    // reports for the same content.
    it("allows a double-quoted value with a trailing inline comment, the ticket's own motivating shape (item A, verified against real sh)", () => {
      expect(
        findUnsafeDotenvAssignments(
          'MAGIC_LINK_FROM_EMAIL="Friendly Job Finder <a@b.com>" # the sender address\n',
        ),
      ).toEqual([]);
    });

    it("allows a single-quoted value with a trailing inline comment (item A, verified against real sh)", () => {
      expect(findUnsafeDotenvAssignments("SOME_KEY='single quoted' # a comment\n")).toEqual([]);
    });

    it("allows a double-quoted value with a glued (unquoted-looking) '#' plus a trailing inline comment (item A, verified against real sh)", () => {
      // The '#' inside "a#b" is glued (no preceding whitespace) and sits
      // INSIDE the quotes, so it is not itself a comment opener either way
      // -- the only question item A fixes is whether the real trailing
      // " # c" comment, AFTER the closing quote, is still wrongly flagged.
      expect(findUnsafeDotenvAssignments('OTHER="a#b" # c\n')).toEqual([]);
    });

    it("still flags a quoted value followed by LIVE unquoted content after the close, not just a comment (the trailing-comment allowance is not a bypass)", () => {
      // `"a # b" $(touch S)` is not "quoted value, then a comment": the
      // content after the closing quote is live, unquoted command
      // substitution. Verified against real sh: sourcing this creates the
      // touched file, so this must stay flagged.
      expect(findUnsafeDotenvAssignments('BAD="a # b" $(touch S)\n')).toEqual([
        { key: "BAD", line: 1 },
      ]);
    });

    // Adversarial review of e154e01 (F1, blocking): the two negative tests
    // above do not actually exercise the new `trailing` branch in
    // matchFullyQuotedToken -- `"a # b" $(touch S)` has its `#` INSIDE the
    // quotes with nothing after the substitution, and `BAD=foo bar #
    // comment` (elsewhere in this file) is unquoted and pre-existing on
    // main. Both pass byte-identically whether or not item A's fix exists.
    // These two close that gap, each pinned directly against the new
    // branch and proven load-bearing by mutation (verified by hand,
    // applying each mutation and re-running):
    //   - glued '#' (no preceding whitespace) right after the closing
    //     quote is NOT a comment opener in POSIX sh -- it's part of the
    //     same word, so `BAD="a"# c` makes dash lose the assignment and
    //     run `c` as a command, exactly like `BAD=foo bar`. Mutation M2
    //     (`/^[ \t]#.*$/` -> `/^[ \t]*#.*$/`, treating a glued `#` as a
    //     comment too) makes this pass as safe; the test below fails
    //     under that mutation.
    //   - `BAD="a" $(touch S) # a comment` is a LIVE EXECUTING bypass:
    //     dash expands and runs $(touch S) as its own word -- separate
    //     from the quoted "a" -- before it ever reaches the real comment
    //     that follows. Verified directly: `sh -n` raises nothing and
    //     `env -i sh -c '. file'` exits 0 and creates the touched file.
    //     Mutation M6 (`/^[ \t]#.*$/` -> `/#/`, matching a `#` ANYWHERE in
    //     the trailing content instead of requiring it to immediately
    //     follow whitespace) makes this pass as safe too; the test below
    //     fails under that mutation.
    it("flags a quoted value immediately followed by a glued '#' with no separating whitespace (F1: glued '#' is not a comment opener)", () => {
      expect(findUnsafeDotenvAssignments('BAD="a"# c\n')).toEqual([{ key: "BAD", line: 1 }]);
    });

    it("flags a quoted value followed by a live command substitution AND a trailing comment -- the comment does not retroactively make the substitution safe (F1: live executing bypass)", () => {
      expect(findUnsafeDotenvAssignments('BAD="a" $(touch S) # a comment\n')).toEqual([
        { key: "BAD", line: 1 },
      ]);
    });

    // F3 (review follow-up, one line): the trailing-comment allowance must
    // recognise a TAB separator, not just a space, same as
    // stripTrailingUnquotedComment's own unquoted-branch regex does.
    // Mutation M4 (`/^[ \t]#.*$/` -> `/^[ ]#.*$/`, dropping tab from the
    // class) makes this fail -- the quoted branch then rejects it and the
    // fallback raw scan flags the value's own quote characters instead.
    it("allows a double-quoted value with a TAB (not just a space) before the trailing comment (F3: pin the tab separator)", () => {
      expect(findUnsafeDotenvAssignments('GOOD="safe value"\t# comment\n')).toEqual([]);
    });

    it("never includes the value itself in the failure message, only the key and line", () => {
      expect(() =>
        assertDotenvFileIsShellSafe("some/path/.env", "SECRET_ENCRYPTION_KEY=top-secret;b\n"),
      ).toThrowError(/SECRET_ENCRYPTION_KEY/);
      expect(() =>
        assertDotenvFileIsShellSafe("some/path/.env", "SECRET_ENCRYPTION_KEY=top-secret;b\n"),
      ).not.toThrowError(/top-secret/);
    });
  });

  describe("passesPosixShellSyntaxCheck (sh -n: parses for syntax only, never executes)", () => {
    it("does not execute a command substitution in the value", () => {
      const sentinel = path.join(tmpdir(), `dotenv-shellcheck-probe-${process.pid}-${Date.now()}`);
      try {
        passesPosixShellSyntaxCheck(`MAGIC=hi $(touch ${sentinel})\n`);
        expect(existsSync(sentinel)).toBe(false);
      } finally {
        rmSync(sentinel, { force: true });
      }
    });

    it("returns 'syntax-error' for an unterminated double-quoted value ('\"a\"b\"'), which 'sh -n' rejects with exit 2", () => {
      expect(passesPosixShellSyntaxCheck('MAGIC="a"b"\n')).toBe("syntax-error");
    });

    it("returns 'syntax-error' for an unterminated single-quoted value (\"'a'b'\")", () => {
      expect(passesPosixShellSyntaxCheck("MAGIC='a'b'\n")).toBe("syntax-error");
    });

    it("returns 'syntax-error' for an 'export'-prefixed line with a metacharacter -- this ticket's own incident", () => {
      expect(
        passesPosixShellSyntaxCheck("export MAGIC_LINK_FROM_EMAIL=Friendly Job Finder <a@b.com>\n"),
      ).toBe("syntax-error");
    });

    it("does NOT catch a syntactically-valid assignment-loss value -- this is why the parser check still exists", () => {
      // `BAD=foo bar` is valid shell: "bar" simply runs as a command with
      // BAD=foo set for that one invocation, silently losing the
      // assignment for the rest of the script. `sh -n` has nothing to
      // flag here; findUnsafeDotenvAssignments does (see the "plain
      // space" test above).
      expect(passesPosixShellSyntaxCheck("BAD=foo bar\n")).toBe("ok");
    });

    it("accepts every value the parser now allows (fix 3's false positives, re-verified against 'sh -n')", () => {
      const inputs = [
        "GOOD=postgres://u:p@h/db?sslmode=require\n",
        "GOOD=hunter2!\n",
        "GOOD=*.txt\n",
        "GOOD=a~b\n",
        "GOOD=value \n",
        "GOOD=value\r\n",
        ['GOOD="-----BEGIN KEY-----', "abc123", '-----END KEY-----"', ""].join("\n"),
      ];
      for (const input of inputs) {
        expect(passesPosixShellSyntaxCheck(input)).toBe("ok");
      }
    });

    // F6: a bare `catch` used to fold "no `sh` on PATH" and "`sh -n`
    // timed out" into the same `false` as a genuine syntax error, so
    // assertDotenvFileIsShellSafe would report "failed a POSIX shell
    // syntax check" when the file was never actually checked at all.
    // Force the same failure mode a broken/minimal container would hit --
    // `sh` not found -- by giving execFileSync an empty PATH, and confirm
    // it is distinguishable from a real syntax error.
    it("distinguishes 'sh' being unavailable on PATH from a genuine syntax error", () => {
      expect(passesPosixShellSyntaxCheck("GOOD=fine\n", { env: { PATH: "" } })).toBe("unavailable");
      expect(passesPosixShellSyntaxCheck('MAGIC="a"b"\n')).toBe("syntax-error");
    });
  });

  describe("assertDotenvFileIsShellSafe (combined: parser + 'sh -n')", () => {
    it("throws on this ticket's own incident reproduced with 'export'", () => {
      expect(() =>
        assertDotenvFileIsShellSafe(
          "some/path/.env",
          "export MAGIC_LINK_FROM_EMAIL=Friendly Job Finder <a@b.com>\n",
        ),
      ).toThrow();
    });

    it("throws on an unterminated quote even though it starts and ends with the same quote character", () => {
      expect(() => assertDotenvFileIsShellSafe("some/path/.env", 'BAD="a"b"\n')).toThrow();
    });

    it("passes every input fix 3 requires to be treated as safe", () => {
      const contents = [
        "PG_URL=postgres://u:p@h/db?sslmode=require",
        "PASSWORD=hunter2!",
        "GLOB=*.txt",
        "HOME_LIKE=a~b",
        "TRAILING_SPACE=value ",
        "TRAILING_CR=value\r",
        "",
        'PEM="-----BEGIN KEY-----',
        "abc123",
        '-----END KEY-----"',
        "",
      ].join("\n");
      expect(() => assertDotenvFileIsShellSafe("some/path/.env", contents)).not.toThrow();
    });
  });

  // Fix 1 (still applies): the committed .env.example, asserted by the
  // combined parser + 'sh -n' check -- never executed, never sourced,
  // cannot hang, names the key/line on a parser failure and never
  // surfaces file content on a syntax-check failure.
  it("the committed .env.example has no unquoted shell-metacharacter values and sources cleanly", () => {
    const contents = readFileSync(REPO_ROOT_ENV_EXAMPLE, "utf8");
    expect(() => assertDotenvFileIsShellSafe(REPO_ROOT_ENV_EXAMPLE, contents)).not.toThrow();
  });

  // Fix 4: extend the identical check to the live .env -- the file that
  // actually broke in this ticket. Safe only because this is a parse
  // plus a syntax-only `sh -n`, never an execute/source, and the
  // assertion failure path above never includes the value. When .env is
  // absent (every agent worktree, CI, a fresh clone) this SKIPS rather
  // than returning -- a bare `return` here used to render as a green
  // pass having asserted nothing at all, in exactly the "absence of
  // output reads like a clean result" trap CLAUDE.md documents for `rtk
  // git log -p`.
  it("the live .env, when present, has no unquoted shell-metacharacter values and sources cleanly", (ctx) => {
    if (!existsSync(REPO_ROOT_DOTENV)) {
      // No argument: vitest 2's `skip()` takes none, so the note this used
      // to pass was silently dropped. The reason is the `it` title's "when
      // present" plus the comment above.
      ctx.skip();
    }
    const contents = readFileSync(REPO_ROOT_DOTENV, "utf8");
    expect(() => assertDotenvFileIsShellSafe(REPO_ROOT_DOTENV, contents)).not.toThrow();
  });
});
