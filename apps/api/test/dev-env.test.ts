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

// Inside POSIX double quotes, `$...`/backticks still expand (command and
// parameter substitution); only single quotes are fully literal. So
// `MAGIC="hi $(id -u)"` is a single quoted token but is NOT safe -- sh
// still runs `id -u`.
const DOUBLE_QUOTE_STILL_EXPANDS = /(?<!\\)[`$]/;

// Returns the quoted content if `value` is EXACTLY one token wrapped in
// `quoteChar` -- the closing quote must be the last character of `value`,
// not merely present somewhere in it. That's the fix for the previous
// version's whitelist, which only checked that the first and last
// characters matched: `"a"b"` and `"foo" >file "bar"` both start and end
// with `"` while containing real unquoted shell syntax in between: the
// first is an unterminated-quote syntax error, the second redirects to a
// file and loses the assignment. Returns null for anything else, so the
// caller falls through to the plain metacharacter scan over the whole
// value.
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
      return j === value.length - 1 ? value.slice(1, j) : null;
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
    return !DOUBLE_QUOTE_STILL_EXPANDS.test(doubleQuoted);
  }

  return !SHELL_METACHARACTERS.test(value);
}

interface UnsafeDotenvAssignment {
  key: string;
  line: number;
}

function unescapedDoubleQuoteCount(text: string): number {
  let count = 0;
  for (let j = 0; j < text.length; j++) {
    if (text[j] === '"' && text[j - 1] !== "\\") {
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

    // A value that opens a double quote without closing it on the same
    // physical line is a multi-line double-quoted value -- a PEM key, a
    // JSON blob -- which both sh and parseEnv read as one value spanning
    // lines. Keep consuming lines until the quote count is even again
    // (or the file ends), instead of judging line 1 in isolation, which
    // used to false-positive: a lone opening `"` fails
    // matchFullyQuotedToken on that line alone.
    if (rawValue.startsWith('"') && unescapedDoubleQuoteCount(rawValue) % 2 !== 0) {
      while (endLine + 1 < lines.length && unescapedDoubleQuoteCount(rawValue) % 2 !== 0) {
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
function passesPosixShellSyntaxCheck(dotenvFileContents: string): boolean {
  const dir = mkdtempSync(path.join(tmpdir(), "dotenv-shell-check-"));
  const file = path.join(dir, "check.env");
  try {
    writeFileSync(file, dotenvFileContents, "utf8");
    execFileSync("sh", ["-n", file], {
      timeout: SH_SYNTAX_CHECK_TIMEOUT_MS,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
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

  if (!passesPosixShellSyntaxCheck(dotenvFileContents)) {
    throw new Error(
      `${filePath} failed a POSIX shell syntax check ('sh -n') -- some line cannot be sourced without aborting the rest of the file (e.g. an 'export'-prefixed or indented assignment with a metacharacter, or an unterminated quote). Run 'sh -n' on the file locally to see exactly where; the diagnostic is not reproduced here because it can echo the offending source line.`,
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

    it("returns false for an unterminated double-quoted value ('\"a\"b\"'), which 'sh -n' rejects with exit 2", () => {
      expect(passesPosixShellSyntaxCheck('MAGIC="a"b"\n')).toBe(false);
    });

    it("returns false for an unterminated single-quoted value (\"'a'b'\")", () => {
      expect(passesPosixShellSyntaxCheck("MAGIC='a'b'\n")).toBe(false);
    });

    it("returns false for an 'export'-prefixed line with a metacharacter -- this ticket's own incident", () => {
      expect(
        passesPosixShellSyntaxCheck("export MAGIC_LINK_FROM_EMAIL=Friendly Job Finder <a@b.com>\n"),
      ).toBe(false);
    });

    it("does NOT catch a syntactically-valid assignment-loss value -- this is why the parser check still exists", () => {
      // `BAD=foo bar` is valid shell: "bar" simply runs as a command with
      // BAD=foo set for that one invocation, silently losing the
      // assignment for the rest of the script. `sh -n` has nothing to
      // flag here; findUnsafeDotenvAssignments does (see the "plain
      // space" test above).
      expect(passesPosixShellSyntaxCheck("BAD=foo bar\n")).toBe(true);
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
        expect(passesPosixShellSyntaxCheck(input)).toBe(true);
      }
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
      ctx.skip("no .env present");
    }
    const contents = readFileSync(REPO_ROOT_DOTENV, "utf8");
    expect(() => assertDotenvFileIsShellSafe(REPO_ROOT_DOTENV, contents)).not.toThrow();
  });
});
