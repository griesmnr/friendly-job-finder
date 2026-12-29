import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FIELD_MAPPING_SCHEMA } from "../src/applybot/fields/mapper.js";
import { EMAIL_CLASSIFICATION_SCHEMA } from "../src/email/classifier.js";
import { SCORING_SCHEMA } from "../src/matching/scoring.js";
import { RESPONSE_SCHEMA } from "../src/resumes/analysis.js";
import { TAILORING_SCHEMA } from "../src/resumes/tailoring.js";

// --------------------------------------------------------------------------
// EVERY structured-output schema in this app, held to the shape rules the
// Anthropic API's own schema validator enforces (ticket ec5de2a).
//
// WHY THIS FILE EXISTS, AND WHY IT IS NOT A TEST ABOUT `polarity`.
// ApplyBot's field-mapping schema declared `type: ["string", "null"]` and
// `enum: ["direct", "negated", null]` on the same property. That is
// well-formed JavaScript, well-formed JSON Schema, and rejected by the API
// with a 400 -- 100% of the time, on every single call. The suite was green
// the whole time, because every test in it feeds a FAKE client (see
// test/setup/no-live-anthropic.ts: a live Anthropic request is impossible
// here, deliberately). A fake accepts any schema object, so no amount of
// call-site testing can catch a schema the API refuses.
//
// Nicole's three real ApplyBot jobs all died on it, in `navigating`, before
// mapping a single control.
//
// WHAT THIS FILE DOES INSTEAD: it re-applies the API's schema rules
// locally, to every schema we send, so a schema that would 400 fails here
// first -- offline, free, and in milliseconds. The rules below are not read
// off the documentation; each was MEASURED against
// POST /v1/messages/count_tokens, which validates `output_config.format.
// schema` exactly as /v1/messages does and costs nothing because it never
// runs inference. Measured 2026-12-29 on claude-sonnet-5-5:
//
//   REJECT  type ["string","null"] + enum ["a","b",null]
//           "Enum value 'a' does not match declared type '['string', 'null']'"
//   REJECT  type ["string","null"] + enum ["a","b"]        (identical message!)
//   REJECT  type "string"          + enum ["a","b",null]
//           "Enum value None does not match declared type 'string'"
//   REJECT  type ["integer","null"] + enum [1,2]
//   REJECT  object without additionalProperties: false
//   REJECT  object with additionalProperties: true
//   REJECT  integer with minimum / maximum
//   ACCEPT  anyOf [{type string, enum [...]}, {type null}]
//   ACCEPT  enum ["a","b",null] with no `type` at all
//   ACCEPT  type ["string","null"] with no enum
//   ACCEPT  type ["string","null"] + const "a"   (so it is `enum`-specific)
//   ACCEPT  a property omitted from `required`
//   ACCEPT  string with maxLength
//
// The second line is the one that matters most: dropping the `null` out of
// the enum -- the obvious reading of the error message -- does NOT fix it.
// An `enum` next to a type ARRAY is rejected whatever the enum contains.
// A nullable enum has to be written as `anyOf`, or as a bare `enum` with no
// `type`. Anyone "fixing" a future one by deleting the null will be told so
// by this file instead of by a user's failed job.
// --------------------------------------------------------------------------

/**
 * Every schema this app puts in `output_config.format`. A schema missing
 * from here is caught by the last test in this file, which reads the source
 * tree rather than trusting this list to be complete.
 */
const SCHEMAS: Record<string, unknown> = {
  SCORING_SCHEMA,
  FIELD_MAPPING_SCHEMA,
  TAILORING_SCHEMA,
  RESPONSE_SCHEMA,
  EMAIL_CLASSIFICATION_SCHEMA,
};

/** The JSON Schema type name the API would give a literal enum member. */
function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

/**
 * Walks a schema and returns one string per violation, each naming the path
 * so a failure points at the property rather than at the whole schema.
 *
 * Deliberately conservative: it reports only shapes MEASURED as rejected
 * above. A rule the API actually tolerates (a property left out of
 * `required`, `maxLength` on a string) is not a violation here, so this
 * cannot go red against a schema the API is happily accepting.
 */
export function structuredOutputSchemaViolations(schema: unknown, path = "$"): string[] {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return [];
  const node = schema as Record<string, unknown>;
  const problems: string[] = [];
  const type = node.type;

  // RULE 1 -- the ec5de2a defect itself. An `enum` may not sit beside a type
  // ARRAY at all, and may not contain a member whose type contradicts a
  // scalar `type`. Both forms are rejected; `anyOf` is how a nullable enum
  // is spelled.
  if (Array.isArray(node.enum)) {
    if (Array.isArray(type)) {
      problems.push(
        `${path}: \`enum\` beside a type array (${JSON.stringify(type)}) is rejected by the API ` +
          "whatever the enum contains -- removing the null will NOT fix it. Write it as " +
          "`anyOf: [{ type: \"string\", enum: [...] }, { type: \"null\" }]`.",
      );
    } else if (typeof type === "string") {
      for (const member of node.enum) {
        if (jsonTypeOf(member) !== type) {
          problems.push(
            `${path}: enum member ${JSON.stringify(member)} is a ${jsonTypeOf(member)}, which ` +
              `contradicts the declared type "${type}". Use \`anyOf\` with one branch per type.`,
          );
        }
      }
    }
  }

  // RULE 2 -- every object must say additionalProperties: false. `true`, and
  // leaving it out, are both rejected.
  if (type === "object" || (Array.isArray(type) && type.includes("object")) || node.properties) {
    if (node.additionalProperties !== false) {
      problems.push(
        `${path}: an object schema must set \`additionalProperties: false\` explicitly ` +
          `(found ${JSON.stringify(node.additionalProperties)}).`,
      );
    }
  }

  // RULE 3 -- numeric bounds are not supported on integer/number.
  for (const keyword of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]) {
    if (keyword in node) {
      problems.push(
        `${path}: \`${keyword}\` is not supported by structured outputs. State the range in the ` +
          "field description and enforce it in code after parsing.",
      );
    }
  }

  // Recurse: properties, array items, and every branch of a combinator.
  const properties = node.properties;
  if (properties && typeof properties === "object") {
    for (const [key, child] of Object.entries(properties as Record<string, unknown>)) {
      problems.push(...structuredOutputSchemaViolations(child, `${path}.${key}`));
    }
  }
  if (node.items) {
    problems.push(...structuredOutputSchemaViolations(node.items, `${path}[]`));
  }
  for (const combinator of ["anyOf", "allOf", "oneOf"]) {
    const branches = node[combinator];
    if (Array.isArray(branches)) {
      branches.forEach((branch, index) => {
        problems.push(
          ...structuredOutputSchemaViolations(branch, `${path}.${combinator}[${index}]`),
        );
      });
    }
  }
  if (node.$defs && typeof node.$defs === "object") {
    for (const [key, child] of Object.entries(node.$defs as Record<string, unknown>)) {
      problems.push(...structuredOutputSchemaViolations(child, `${path}.$defs.${key}`));
    }
  }

  return problems;
}

describe("the shape rules the API's schema validator enforces", () => {
  it("rejects the exact shape that killed every ApplyBot job (ec5de2a)", () => {
    const dead = {
      type: "object",
      additionalProperties: false,
      properties: {
        polarity: { type: ["string", "null"], enum: ["direct", "negated", null] },
      },
    };
    expect(structuredOutputSchemaViolations(dead)).toEqual([
      expect.stringContaining("$.polarity: `enum` beside a type array"),
    ]);
  });

  it("still rejects it with the null taken out of the enum -- the fix that looks right", () => {
    // Measured: the API returns the IDENTICAL 400 for this. The whole point
    // of the rule is that the error message misleads you into writing this.
    const stillDead = {
      type: "object",
      additionalProperties: false,
      properties: { polarity: { type: ["string", "null"], enum: ["direct", "negated"] } },
    };
    expect(structuredOutputSchemaViolations(stillDead)).toHaveLength(1);
  });

  it("rejects a null smuggled into an enum under a scalar type", () => {
    expect(
      structuredOutputSchemaViolations({
        type: "object",
        additionalProperties: false,
        properties: { polarity: { type: "string", enum: ["direct", null] } },
      }),
    ).toEqual([expect.stringContaining("contradicts the declared type")]);
  });

  it("accepts the two shapes the API actually takes for a nullable enum", () => {
    const anyOfForm = {
      type: "object",
      additionalProperties: false,
      properties: {
        polarity: { anyOf: [{ type: "string", enum: ["direct", "negated"] }, { type: "null" }] },
      },
    };
    const bareEnumForm = {
      type: "object",
      additionalProperties: false,
      properties: { polarity: { enum: ["direct", "negated", null] } },
    };
    expect(structuredOutputSchemaViolations(anyOfForm)).toEqual([]);
    expect(structuredOutputSchemaViolations(bareEnumForm)).toEqual([]);
  });

  it("finds a violation nested inside array items and combinator branches", () => {
    // The defect was three levels down -- properties.mappings.items
    // .properties.polarity -- so a walker that only checked the top level
    // would have been green too.
    const nested = {
      type: "object",
      additionalProperties: false,
      properties: {
        mappings: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            properties: { polarity: { type: ["string", "null"], enum: ["direct"] } },
          },
        },
      },
    };
    expect(structuredOutputSchemaViolations(nested)).toEqual([
      expect.stringContaining("$.mappings[].polarity"),
    ]);
  });

  it("requires additionalProperties: false on every object, at any depth", () => {
    expect(
      structuredOutputSchemaViolations({ type: "object", properties: { a: { type: "string" } } }),
    ).toEqual([expect.stringContaining("additionalProperties: false")]);
  });

  it("rejects numeric bounds, and tolerates what the API tolerates", () => {
    expect(
      structuredOutputSchemaViolations({
        type: "object",
        additionalProperties: false,
        properties: { score: { type: "integer", minimum: 0, maximum: 100 } },
      }),
    ).toHaveLength(2);
    // Measured ACCEPT: an optional property and a string maxLength. Neither
    // is a violation, so this file cannot red a schema the API is taking.
    expect(
      structuredOutputSchemaViolations({
        type: "object",
        additionalProperties: false,
        properties: { a: { type: "string", maxLength: 20 }, b: { type: "string" } },
        required: ["a"],
      }),
    ).toEqual([]);
  });
});

describe("every structured-output schema this app sends", () => {
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    it(`${name} is a shape the API accepts`, () => {
      expect(structuredOutputSchemaViolations(schema, name)).toEqual([]);
    });
  }

  it("covers EVERY schema in src -- a new one fails here until it is listed", () => {
    // The sweep half of ec5de2a. Without this, the file above protects the
    // five schemas that existed on the day it was written and nothing else,
    // which is exactly how one malformed schema survived a 3,500-test suite.
    const srcRoot = new URL("../src/", import.meta.url).pathname;
    const declared: string[] = [];
    const callSiteFiles: string[] = [];

    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        const source = readFileSync(full, "utf8");
        for (const match of source.matchAll(/^(?:export )?const ([A-Za-z0-9_]*SCHEMA) = \{/gm)) {
          declared.push(match[1]);
        }
        if (/format: \{ type: "json_schema"/.test(source)) {
          callSiteFiles.push(full.slice(srcRoot.length));
        }
      }
    };
    walk(srcRoot);

    // Every `*_SCHEMA` constant in src is covered above.
    expect(declared.sort()).toEqual(Object.keys(SCHEMAS).sort());
    // And every file that sends one is a file one of those came from, so a
    // schema built inline at a call site (rather than as a named constant)
    // cannot slip past the check above.
    expect(callSiteFiles.sort()).toEqual([
      "applybot/fields/mapper.ts",
      "email/classifier.ts",
      "matching/scoring.ts",
      "resumes/analysis.ts",
      "resumes/tailoring.ts",
    ]);
  });
});
