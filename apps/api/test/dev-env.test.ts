import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { mergeDotenvOverAmbient } from "../scripts/dev-env.js";

// Same path math as apps/api/scripts/dev.ts's envPath: this file lives at
// apps/api/test/, three levels under the repo root.
const REPO_ROOT_ENV_EXAMPLE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../.env.example",
);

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
