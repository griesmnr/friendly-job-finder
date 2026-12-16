import { existsSync, readFileSync } from "node:fs";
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

// Ticket 9627a52, review-fix round: an unquoted value containing a shell
// metacharacter -- the live .env's
// `MAGIC_LINK_FROM_EMAIL=Friendly Job Finder <email>` -- makes a POSIX
// shell parse `<` as an input redirect and abort the ENTIRE source with a
// syntax error. up.sh (gitignored, not in this repo), Nicole's container
// recovery script, sources .env exactly that way:
// `set -a; . /workspace/.env 2>/dev/null; set +a`, with stderr discarded,
// so that abort is silent.
//
// The first version of this guard also sourced the file with a real
// shell to "prove" it was safe. Adversarial review found that approach
// was wrong on every axis that matters here:
//   1. It only catches SYNTAX errors, not the metacharacter class it
//      claims to guard. `>`, `|`, `;`, `&`, backticks, `$(...)`, and a
//      plain unquoted space are all syntactically valid shell -- sh
//      parses and RUNS them -- so the old guard reported PASS while
//      quietly redirecting output to a stray file, running a pipeline,
//      or silently dropping an assignment (`a|b` never sets `BAD` at
//      all, which is the exact "assignment silently skipped" failure
//      this ticket exists to prevent).
//   2. It EXECUTES a committed, world-editable file. A value like
//      `hello-$(touch some/path)` runs on every `vitest` invocation of
//      anyone who checks out a branch containing it.
//   3. It can hang the whole suite: no `timeout` was passed to
//      execFileSync, which blocks the worker synchronously, and this
//      repo's vitest config disables file parallelism -- one value like
//      `x$(sleep 12)` stalls every other test behind it.
//
// Parsing instead of executing avoids all three: it cannot run anything,
// cannot hang, and names the exact key/line so the failure is legible
// even when `rtk vitest` strips a raw shell error down to
// "Command failed: sh -c ...".
const SHELL_METACHARACTERS = /[ \t|&;()<>`$\\*?#~!'"]/;

function isSafeDotenvValue(rawValue: string): boolean {
  if (rawValue === "") {
    return true;
  }
  const isDoubleQuoted = rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"');
  const isSingleQuoted = rawValue.length >= 2 && rawValue.startsWith("'") && rawValue.endsWith("'");
  if (isDoubleQuoted || isSingleQuoted) {
    return true;
  }
  return !SHELL_METACHARACTERS.test(rawValue);
}

interface UnsafeDotenvAssignment {
  key: string;
  line: number;
}

// Deliberately NOT node:util's parseEnv: parseEnv's job is to resolve a
// value (strip quotes, interpret escapes), which is exactly the
// information this check needs to see RAW -- a value is safe only because
// of its unresolved quoting, so unquoting it first would throw away the
// one thing being verified. This scans the file's own raw lines instead,
// which is also what lets it report a line number.
function findUnsafeDotenvAssignments(dotenvFileContents: string): UnsafeDotenvAssignment[] {
  const unsafe: UnsafeDotenvAssignment[] = [];
  const lines = dotenvFileContents.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }

    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) {
      continue; // not a KEY=VALUE line (e.g. `export FOO` with no `=`)
    }

    const [, key, rawValue] = match;
    if (!isSafeDotenvValue(rawValue)) {
      unsafe.push({ key, line: i + 1 });
    }
  }

  return unsafe;
}

// NEVER include `rawValue`/the matched value in this message -- only the
// key name and line number. .env can (and did) hold secrets; the whole
// point of fix 2 below is extending this check to that file without ever
// surfacing what it contains.
function assertDotenvFileIsShellSafe(filePath: string, dotenvFileContents: string): void {
  const unsafe = findUnsafeDotenvAssignments(dotenvFileContents);
  if (unsafe.length > 0) {
    const detail = unsafe.map((u) => `${u.key} (${filePath}:${u.line})`).join(", ");
    throw new Error(
      `Unquoted value(s) containing shell-significant characters -- quote the value or remove the metacharacter(s): ${detail}`,
    );
  }
}

describe("dotenv files contain no unquoted shell-metacharacter values (ticket 9627a52)", () => {
  describe("findUnsafeDotenvAssignments", () => {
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

    it("never includes the value itself in the failure message, only the key and line", () => {
      expect(() =>
        assertDotenvFileIsShellSafe("some/path/.env", "SECRET_ENCRYPTION_KEY=top-secret;b\n"),
      ).toThrowError(/SECRET_ENCRYPTION_KEY/);
      expect(() =>
        assertDotenvFileIsShellSafe("some/path/.env", "SECRET_ENCRYPTION_KEY=top-secret;b\n"),
      ).not.toThrowError(/top-secret/);
    });
  });

  // Fix 1: the committed .env.example, asserted by parsing -- never
  // executed, never sourced, cannot hang, names the key and line on
  // failure.
  it("the committed .env.example has no unquoted shell-metacharacter values", () => {
    const contents = readFileSync(REPO_ROOT_ENV_EXAMPLE, "utf8");
    expect(() => assertDotenvFileIsShellSafe(REPO_ROOT_ENV_EXAMPLE, contents)).not.toThrow();
  });

  // Fix 2: extend the identical, parse-only check to the live .env --
  // the file that actually broke in this ticket. Safe only because this
  // is a parse, never an execute/source/spawn, and the assertion failure
  // path above never includes the value. Skips cleanly when .env doesn't
  // exist (CI, a fresh clone): absence is not a failure.
  it("the live .env, when present, has no unquoted shell-metacharacter values", () => {
    if (!existsSync(REPO_ROOT_DOTENV)) {
      return;
    }
    const contents = readFileSync(REPO_ROOT_DOTENV, "utf8");
    expect(() => assertDotenvFileIsShellSafe(REPO_ROOT_DOTENV, contents)).not.toThrow();
  });
});
