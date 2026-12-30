import net from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { REQUEST_TIMEOUT_MS, buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import { createSession, createUser } from "../src/db/queries.js";
import {
  MAX_RESUME_SIZE_BYTES,
  MAX_RESUME_UPLOAD_FIELD_SIZE_BYTES,
  RESUME_UPLOAD_MULTIPART_LIMITS,
} from "../src/resumes/config.js";
import { buildTestDocx } from "./helpers/docx-fixture.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// THE LAYER IN FRONT OF THE .docx GATE (ticket cac43a7): how much of a
// request this app will read at all, how long a client gets to send it, and
// what a client is told when its body arrives incomplete.
//
// These are not format checks, and this file deliberately does not re-test
// any of 87295d9's refusal table -- test/onboarding-resume.test.ts and
// test/resume-upload.test.ts own that, and the point here is that the limits
// in front of it do not change any of it. What this file covers:
//
//  1. Every limit in RESUME_UPLOAD_MULTIPART_LIMITS answers something
//     legible when a real request exceeds it, on BOTH upload routes -- the
//     thing the 0c56e1f review proved a config-object assertion cannot show,
//     because the plausible-looking `bodyLimit` on both routes is inert.
//  2. The shapes apps/web actually sends still succeed at those limits.
//  3. A truncated body answers 400 truncated_upload instead of the 500 it
//     used to, with a message that names no library, and leaves the
//     connection usable.
//  4. The request timeout is configured, is actually in force (which is not
//     the same thing -- see REQUEST_TIMEOUT_MS's comment on headersTimeout),
//     fires, releases what it was holding, and does not touch a request
//     whose body has already arrived.
//
// Runs against a REAL Postgres like test/resume-upload.test.ts, because
// "nothing was stored" is asserted from the table rather than from the
// response.
// --------------------------------------------------------------------------

const BOUNDARY = "upload-limits-test-boundary";
const TEST_DOCX = buildTestDocx(["Jordan Avery", "Backend Engineer"]);

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM resumes LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `upload-limits.test.ts needs a real, migrated Postgres (resumes table). Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, ["users", "resumes", "sessions"]);
});

afterAll(async () => {
  await closePool();
});

interface PartSpec {
  fieldName: string;
  filename?: string;
  contentType?: string;
  content: string | Buffer;
}

function multipartBody(parts: PartSpec[]): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const disposition =
      part.filename === undefined
        ? `Content-Disposition: form-data; name="${part.fieldName}"`
        : `Content-Disposition: form-data; name="${part.fieldName}"; filename="${part.filename}"`;
    const header = [`--${BOUNDARY}`, disposition];
    if (part.contentType !== undefined) header.push(`Content-Type: ${part.contentType}`);
    header.push("", "");
    chunks.push(Buffer.from(header.join("\r\n")));
    chunks.push(typeof part.content === "string" ? Buffer.from(part.content) : part.content);
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(chunks);
}

/** The file part every case here uses when the file itself is not the point. */
const RESUME_PART: PartSpec = {
  fieldName: "resume",
  filename: "resume.docx",
  contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  content: TEST_DOCX,
};

async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  return token;
}

async function countResumeRows(): Promise<number> {
  const result = await pool.query<{ count: string }>("SELECT count(*)::text AS count FROM resumes");
  return Number(result.rows[0].count);
}

// --------------------------------------------------------------------------
// 1. The configured numbers, and whether they are actually in force.
// --------------------------------------------------------------------------

describe("the server's request timeout is configured AND effective", () => {
  it("sets requestTimeout to REQUEST_TIMEOUT_MS rather than leaving Fastify's 0", () => {
    const app = buildApp({ logger: false });
    try {
      expect(REQUEST_TIMEOUT_MS).toBeGreaterThan(0);
      expect(app.server.requestTimeout).toBe(REQUEST_TIMEOUT_MS);
    } finally {
      void app.close();
    }
  });

  /**
   * THE TRAP, AS A TEST. Node raises requestTimeout to headersTimeout when
   * headersTimeout is the larger of the two, so a requestTimeout under
   * Fastify's default 60s headersTimeout is silently not the timeout that
   * was set -- it looks configured and is not. Measured directly against
   * Node 22.23: requestTimeout 600ms with headersTimeout 60s did not fire
   * at 600ms, 3s or 5s.
   */
  it("keeps requestTimeout above headersTimeout, so the configured value is the one in force", () => {
    const app = buildApp({ logger: false });
    try {
      expect(app.server.requestTimeout).toBeGreaterThan(app.server.headersTimeout);
    } finally {
      void app.close();
    }
  });

  /** The two derived values are Math.min against Node's own defaults, so at
   * the production timeout they must still BE Node's defaults -- this is
   * what keeps the fix to one property rather than three. */
  it("leaves Node's own headers timeout and connection sweep untouched in production", () => {
    const app = buildApp({ logger: false });
    try {
      expect(app.server.headersTimeout).toBe(60_000);
      expect(
        (app.server as unknown as { connectionsCheckingInterval: number })
          .connectionsCheckingInterval,
      ).toBe(30_000);
    } finally {
      void app.close();
    }
  });
});

describe("the multipart limits are chosen, not inherited", () => {
  it("sets every limit a multipart request has, sized to one file and one name field", () => {
    expect(RESUME_UPLOAD_MULTIPART_LIMITS).toEqual({
      fileSize: MAX_RESUME_SIZE_BYTES,
      files: 1,
      fields: 1,
      parts: 2,
      fieldSize: MAX_RESUME_UPLOAD_FIELD_SIZE_BYTES,
    });
  });

  /** The floor MAX_RESUME_UPLOAD_FIELD_SIZE_BYTES' own comment argues for:
   * below 200 code points x 4 UTF-8 bytes, busboy's truncation could clip a
   * legitimate maximum-length name into a shorter one that still validates. */
  it("keeps fieldSize above the largest name validateResumeName would accept", () => {
    expect(MAX_RESUME_UPLOAD_FIELD_SIZE_BYTES).toBeGreaterThanOrEqual(4 * 200);
  });

  /**
   * AND BELOW THE DEFAULT IT REPLACED. Without this the field-size work is
   * untestable by mutation: every assertion that scales off the constant
   * keeps passing when the constant is put back to busboy's 1 MB default,
   * which is exactly what this ticket exists to stop being the value.
   */
  it("keeps fieldSize far below busboy's 1 MB default", () => {
    const BUSBOY_DEFAULT_FIELD_SIZE_BYTES = 1024 * 1024;
    expect(MAX_RESUME_UPLOAD_FIELD_SIZE_BYTES).toBeLessThan(BUSBOY_DEFAULT_FIELD_SIZE_BYTES / 100);
  });
});

/**
 * A FIXED size, not one derived from the limit. An over-long-field test
 * written as `"n".repeat(LIMIT + 1)` survives the limit being put back to
 * busboy's 1 MB default, because the payload grows with it -- measured, and
 * the reason this constant is spelled out here instead. The guard inside
 * the test keeps it honest if the limit is ever raised past it.
 */
const OVERSIZED_FIELD_BYTES = 4096;

// --------------------------------------------------------------------------
// 2. Each limit, against both real routes.
//
// app.inject() drives the whole server pipeline -- content-type parser,
// plugin limits, route -- which is what the ticket means by "at the server
// path". The cases that depend on WHEN bytes arrive (truncation, the
// timeout) cannot use it and are on a real socket further down.
// --------------------------------------------------------------------------

interface UploadRoute {
  label: string;
  url: string;
  /** Extra parts a legitimate request to this route must carry. */
  extraParts: PartSpec[];
  needsSession: boolean;
}

const ROUTES: UploadRoute[] = [
  // apps/web's uploadResume appends only `resume`, so the pre-auth shape is
  // one part.
  {
    label: "POST /onboarding/resume (pre-auth)",
    url: "/onboarding/resume",
    extraParts: [],
    needsSession: false,
  },
  // addResume appends `resume` and `name`, so the signed-in shape is two.
  {
    label: "POST /resumes (signed in)",
    url: "/resumes",
    extraParts: [{ fieldName: "name", content: "Resume 2" }],
    needsSession: true,
  },
];

for (const route of ROUTES) {
  describe(`${route.label} -- multipart limits`, () => {
    let app: ReturnType<typeof buildApp>;
    let cookie: string | undefined;

    beforeEach(async () => {
      app = buildApp({ logger: false });
      if (route.needsSession) {
        const user = await createUser("limits@example.com");
        cookie = `${SESSION_COOKIE_NAME}=${await signInAs(user.id)}`;
      } else {
        cookie = undefined;
      }
    });

    function post(body: Buffer) {
      const headers: Record<string, string> = {
        "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
      };
      if (cookie !== undefined) headers.cookie = cookie;
      return app.inject({ method: "POST", url: route.url, headers, payload: body });
    }

    it("still accepts the shape apps/web actually sends", async () => {
      const response = await post(multipartBody([RESUME_PART, ...route.extraParts]));
      expect(response.statusCode).toBe(200);
      expect(await countResumeRows()).toBe(1);
    });

    /**
     * THE LIMITS DO NOT TURN "UNKNOWN FIELD" INTO "REJECTED BY NAME".
     * collectResumeUploadParts still reads any field but `name` off the
     * wire and ignores it; `fields: 1` only bounds HOW MANY fields may
     * arrive, not which. This matters because test/resume-upload.test.ts's
     * userId case had to change from "ignored" to "refused" when the limit
     * landed (four fields), and that must not be mistaken for the server
     * having started to police field names.
     *
     * Driven on the pre-auth route only, because it is the one whose
     * contract leaves the single field slot free -- POST /resumes requires
     * `name`, so there is no room there for an unknown field to be ignored
     * in, which is itself the point.
     */
    if (!route.needsSession) {
      it("still reads and ignores an unknown field that fits inside the one-field budget", async () => {
        const response = await post(
          multipartBody([{ fieldName: "userId", content: "someone-else" }, RESUME_PART]),
        );
        expect(response.statusCode).toBe(200);
        expect(await countResumeRows()).toBe(1);
      });
    }

    it("refuses one part more than the contract needs with 413 FST_PARTS_LIMIT", async () => {
      const response = await post(
        multipartBody([
          RESUME_PART,
          { fieldName: "name", content: "Resume 2" },
          { fieldName: "extra", content: "x" },
        ]),
      );
      expect(response.statusCode).toBe(413);
      expect(response.json().code).toBe("FST_PARTS_LIMIT");
      expect(await countResumeRows()).toBe(0);
    });

    it("refuses a second non-file field with 413 FST_FIELDS_LIMIT", async () => {
      const response = await post(
        multipartBody([
          { fieldName: "name", content: "Resume 2" },
          { fieldName: "userId", content: "someone-else" },
        ]),
      );
      expect(response.statusCode).toBe(413);
      expect(response.json().code).toBe("FST_FIELDS_LIMIT");
      expect(await countResumeRows()).toBe(0);
    });

    /**
     * THE LIMIT WITH NO ERROR OF ITS OWN. busboy truncates an over-long
     * field and sets `valueTruncated` instead of raising, so before this
     * ticket this exact request answered 200 with the truncation silently
     * discarded (measured: a 1,200,000-byte field under a name other than
     * `name`). The field must be refused by NAME, not by relying on the
     * clipped value happening to fail validateResumeName.
     */
    it("refuses an over-long field with 400 field_too_long, naming the field", async () => {
      expect(OVERSIZED_FIELD_BYTES).toBeGreaterThan(MAX_RESUME_UPLOAD_FIELD_SIZE_BYTES);
      const response = await post(
        multipartBody([
          RESUME_PART,
          { fieldName: "name", content: "n".repeat(OVERSIZED_FIELD_BYTES) },
        ]),
      );
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe("field_too_long");
      expect(response.json().message).toContain("`name`");
      expect(await countResumeRows()).toBe(0);
    });

    /**
     * THE ORIGINAL DEMONSTRATION from 87295d9's comment #2, at its own
     * scale: fifteen 1,000,000-byte junk fields plus a tiny file -- a
     * 15 MB body -- answered 200 on a route whose bodyLimit is 10 MB,
     * because bodyLimit does not bound a multipart request. It is now
     * refused, and the server reads kilobytes of it rather than megabytes.
     */
    it("refuses the 15-field, 15MB junk body that used to answer 200", async () => {
      const junk: PartSpec[] = [];
      for (let i = 0; i < 15; i += 1) {
        junk.push({ fieldName: `junk${i}`, content: "x".repeat(1_000_000) });
      }
      const response = await post(multipartBody([...junk, RESUME_PART]));
      expect(response.statusCode).toBe(413);
      expect(await countResumeRows()).toBe(0);
    });

    /** The one limit that was already deliberate must answer exactly as it
     * did before: the new limits sit in front of it and must not take it
     * over. */
    it("still answers 413 FST_REQ_FILE_TOO_LARGE for an oversized file", async () => {
      const response = await post(
        multipartBody([
          {
            ...RESUME_PART,
            content: Buffer.alloc(MAX_RESUME_SIZE_BYTES + 1024, 0x41),
          },
          ...route.extraParts,
        ]),
      );
      expect(response.statusCode).toBe(413);
      expect(response.json().code).toBe("FST_REQ_FILE_TOO_LARGE");
      expect(await countResumeRows()).toBe(0);
    });
  });
}

// --------------------------------------------------------------------------
// 3 & 4. The cases that depend on WHEN bytes arrive: a truncated body and a
// request that never finishes. Both need a real socket -- app.inject() hands
// the parser one pre-assembled, complete buffer, so neither shape exists
// there (the same limitation test/resume-upload.test.ts's drain tests flag).
// --------------------------------------------------------------------------

interface RawResponse {
  statusCode: number;
  body: string;
}

/**
 * ticket b4c254d. `timeoutMs` used to default to 10,000ms, which is a trap
 * with a safe appearance: vitest's own per-test budget in this package is
 * 5,000ms (`vitest.config.ts` sets no `testTimeout`), so any call that
 * omitted the argument inside a test on that default budget produced a
 * guard that could NEVER fire -- the outer budget always wins first, and
 * the failure arrives as vitest's generic "Test timed out in 5000ms"
 * instead of this guard's own "timed out waiting for an HTTP response",
 * which is strictly worse than having no guard at all. This has happened
 * three times in this file's history (see ticket 340ed9b). Making the
 * parameter required makes the omission unrepresentable: every call site
 * must state a number, which puts the budget question in front of its
 * author instead of silently defaulting past it.
 *
 * WHY THE GUARD IS NOT DERIVED FROM THE TEST'S BUDGET, which is the first
 * thing the next author will ask. It was proposed on b4c254d and measured
 * to be actively harmful: under vitest 2.1.9 the task object carries no
 * `timeout` field at all, so the only number reachable at runtime is
 * `config.testTimeout`, which returns the package default 5,000 even inside
 * a test declared `it(..., 15_000)` -- a derived guard there would compute
 * about 4,000ms, TIGHTER than the 12,000ms guard that exists precisely
 * because that handler deliberately sleeps 2,400ms, and would fire under
 * load with a confident, specific, FALSE diagnosis. The two numbers are also
 * different concepts: the guard bounds "how long before we call this a
 * hang", reasoned from the mechanism (see each test's TIMING comment), while
 * the budget is vitest's unrelated ceiling, which 340ed9b raised for two
 * reasons of its own -- contention margin on "releases the suspended part
 * iteration" (its per-test decision 2), and on this test so that the 12,000ms
 * guard it deliberately left alone could reach its own message at all before
 * the budget fired (decision 3). Coupling them would have silently moved
 * guards for reasons that have nothing to do with what counts as a hang.
 *
 * So the pair is VERIFIED instead, never computed: ticket f8913e0's
 * test/upload-limits-guard-coherence.test.ts parses this file and fails if
 * any guard here -- or the sum of a test's sequential guards -- is not under
 * the budget written on its own `it`. That closes the INCOHERENCE path the
 * required parameter leaves open: `readOneResponse(socket, buffered,
 * 60_000)` still compiles, and was still exactly as broken as the original
 * 6,000ms and 12,000ms guards, until that check existed.
 */
function readOneResponse(
  socket: net.Socket,
  buffered: { data: Buffer },
  timeoutMs: number,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    function tryParse(): boolean {
      const headerEnd = buffered.data.indexOf("\r\n\r\n");
      if (headerEnd === -1) return false;
      const headerText = buffered.data.subarray(0, headerEnd).toString("latin1");
      const [statusLine, ...headerLines] = headerText.split("\r\n");
      const headers: Record<string, string> = {};
      for (const line of headerLines) {
        const idx = line.indexOf(":");
        if (idx > 0) headers[line.slice(0, idx).toLowerCase().trim()] = line.slice(idx + 1).trim();
      }
      const contentLength = Number(headers["content-length"] ?? "0");
      const bodyStart = headerEnd + 4;
      if (buffered.data.length - bodyStart < contentLength) return false;
      const body = buffered.data.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
      buffered.data = buffered.data.subarray(bodyStart + contentLength);
      cleanup();
      resolve({ statusCode: Number(statusLine.split(" ")[1]), body });
      return true;
    }
    function onData(chunk: Buffer) {
      buffered.data = Buffer.concat([buffered.data, chunk]);
      tryParse();
    }
    function onClose() {
      cleanup();
      reject(
        new Error(
          `connection closed before a complete response arrived (got ${JSON.stringify(
            buffered.data.toString("utf8").slice(0, 200),
          )})`,
        ),
      );
    }
    function onError(err: Error) {
      cleanup();
      reject(err);
    }
    function cleanup() {
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.off("error", onError);
      clearTimeout(timer);
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for an HTTP response"));
    }, timeoutMs);
    socket.on("data", onData);
    socket.on("close", onClose);
    socket.on("error", onError);
    tryParse();
  });
}

function writeChunk(socket: net.Socket, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(chunk, (err) => (err ? reject(err) : resolve()));
  });
}

async function connect(app: ReturnType<typeof buildApp>): Promise<net.Socket> {
  const address = app.server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected a listening TCP server");
  }
  const socket = net.connect({ host: "127.0.0.1", port: address.port });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return socket;
}

function requestHead(options: {
  url: string;
  contentLength: number;
  cookie?: string;
}): Buffer {
  const lines = [
    `POST ${options.url} HTTP/1.1`,
    "Host: 127.0.0.1",
    `Content-Type: multipart/form-data; boundary=${BOUNDARY}`,
    `Content-Length: ${options.contentLength}`,
    "Connection: keep-alive",
  ];
  if (options.cookie !== undefined) lines.push(`Cookie: ${options.cookie}`);
  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`);
}

/**
 * ticket 340ed9b, FIX 1 (review-fix pass). readOneResponse's own default
 * (10,000ms) is incoherent against THIS block's test budget: every `it`
 * below is on vitest's unraised default 5,000ms, so a guard of 10,000ms
 * can never fire -- the outer budget always wins first, and a real hang
 * here (the exact bug this file exists to catch -- see "a request that
 * never finishes arriving" below) would be reported as vitest's generic
 * "Test timed out in 5000ms" instead of this guard's own "timed out
 * waiting for an HTTP response", losing the diagnostic.
 *
 * These are real-socket round trips against a server built with
 * production's 5-minute requestTimeout (buildApp's default, untouched in
 * this block -- unlike "a request that never finishes arriving" below,
 * which shortens it on purpose), and the response in every case here comes
 * from parse/validation handling, not from any timeout firing, so it
 * resolves in low tens of milliseconds. An explicit guard well under the
 * 5,000ms budget is both reachable and generous. See the ticket report for
 * the measured quiet arrival times at each of the four call sites below.
 */
const TRUNCATED_UPLOAD_RESPONSE_TIMEOUT_MS = 3_000;

for (const route of ROUTES) {
  describe(`${route.label} -- a truncated body (real socket)`, () => {
    let app: ReturnType<typeof buildApp>;
    let cookie: string | undefined;

    beforeEach(async () => {
      app = buildApp({ logger: false });
      await app.listen({ host: "127.0.0.1", port: 0 });
      if (route.needsSession) {
        const user = await createUser("truncated@example.com");
        cookie = `${SESSION_COOKIE_NAME}=${await signInAs(user.id)}`;
      } else {
        cookie = undefined;
      }
    });

    afterEach(async () => {
      await app.close();
    });

    /**
     * TWO PLACES A BODY CAN STOP, and they are NOT the same case inside
     * busboy -- which is why both are driven here rather than whichever one
     * a single "chop the last N bytes" happened to produce on each route.
     *
     *  - MID-PART: the file part's own bytes stop part-way. Dicer raises
     *    "Part terminated early due to unexpected end of multipart data" on
     *    the part this app is reading.
     *  - BETWEEN PARTS: everything up to a part boundary arrived and the
     *    closing boundary never did. Dicer raises the bare, CAPITALISED
     *    "Unexpected end of multipart data" instead.
     *
     * A first version of isTruncatedUploadError matched that phrase
     * case-sensitively and so recognized only the first, which left the
     * between-parts shape answering 500 on POST /resumes while POST
     * /onboarding/resume looked fixed -- caught by this file having both.
     */
    const cuts: Array<{ label: string; build: () => Buffer }> = [
      {
        label: "mid-file-part",
        build: () => {
          const header = multipartBody([{ ...RESUME_PART, content: "" }]);
          // Part headers plus only the first few hundred file bytes, and
          // nothing that closes the part.
          return Buffer.concat([
            header.subarray(0, header.indexOf(`\r\n--${BOUNDARY}--`)),
            TEST_DOCX.subarray(0, 200),
          ]);
        },
      },
      {
        label: "between-parts",
        build: () => {
          const whole = multipartBody([RESUME_PART, ...route.extraParts]);
          // Everything except the closing boundary line.
          return whole.subarray(0, whole.lastIndexOf(`--${BOUNDARY}--`));
        },
      },
    ];

    for (const cutCase of cuts) {
      /**
       * A body whose Content-Length is satisfied exactly but whose
       * multipart framing never closes. This is what a client whose
       * connection dropped produces; on `main` it reached Fastify's default
       * error handler and the client got a 500 carrying busboy's phrasing.
       */
      it(`answers 400 truncated_upload for a body cut ${cutCase.label}, not the 500 it used to`, async () => {
        const socket = await connect(app);
        const buffered = { data: Buffer.alloc(0) };
        try {
          const cut = cutCase.build();
          const responsePromise = readOneResponse(
            socket,
            buffered,
            TRUNCATED_UPLOAD_RESPONSE_TIMEOUT_MS,
          );
          await writeChunk(
            socket,
            Buffer.concat([
              requestHead({ url: route.url, contentLength: cut.length, cookie }),
              cut,
            ]),
          );
          const response = await responsePromise;

          expect(response.statusCode).toBe(400);
          const payload = JSON.parse(response.body);
          expect(payload.error).toBe("truncated_upload");
          expect(payload.message).toMatch(/arrived incomplete/i);
          expect(await countResumeRows()).toBe(0);
        } finally {
          socket.destroy();
        }
      });

      /** A pre-auth refusal is the one thing an anonymous caller can always
       * read, so it must name nothing internal. `main`'s 500 named busboy's
       * own parser phrasing; the stack and the node_modules path stayed in
       * the log, and must keep staying there. */
      it(`names no library, parser, boundary or path when cut ${cutCase.label}`, async () => {
        const socket = await connect(app);
        const buffered = { data: Buffer.alloc(0) };
        try {
          const cut = cutCase.build();
          const responsePromise = readOneResponse(
            socket,
            buffered,
            TRUNCATED_UPLOAD_RESPONSE_TIMEOUT_MS,
          );
          await writeChunk(
            socket,
            Buffer.concat([
              requestHead({ url: route.url, contentLength: cut.length, cookie }),
              cut,
            ]),
          );
          const response = await responsePromise;

          for (const forbidden of [
            "multipart",
            "busboy",
            "dicer",
            "boundary",
            "node_modules",
            "/workspace",
            "Error:",
            "    at ",
            BOUNDARY,
          ]) {
            expect(response.body.toLowerCase()).not.toContain(forbidden.toLowerCase());
          }
        } finally {
          socket.destroy();
        }
      });
    }

    /**
     * THE REFUSAL MUST NOT WEDGE THE CONNECTION. The body was complete as
     * far as HTTP is concerned (Content-Length was satisfied), so the
     * socket is still a valid keep-alive connection afterwards -- a second
     * request down the SAME socket has to get a real answer, or one
     * truncated upload costs the client its connection too.
     */
    it("leaves the keep-alive connection usable for the next request", async () => {
      const socket = await connect(app);
      const buffered = { data: Buffer.alloc(0) };
      try {
        const cut = cuts[0].build();
        const firstPromise = readOneResponse(
          socket,
          buffered,
          TRUNCATED_UPLOAD_RESPONSE_TIMEOUT_MS,
        );
        await writeChunk(
          socket,
          Buffer.concat([requestHead({ url: route.url, contentLength: cut.length, cookie }), cut]),
        );
        expect((await firstPromise).statusCode).toBe(400);

        await writeChunk(
          socket,
          Buffer.from(
            ["GET /health HTTP/1.1", "Host: 127.0.0.1", "Connection: keep-alive", "", ""].join(
              "\r\n",
            ),
          ),
        );
        const second = await readOneResponse(
          socket,
          buffered,
          TRUNCATED_UPLOAD_RESPONSE_TIMEOUT_MS,
        );
        expect(second.statusCode).toBe(200);
      } finally {
        socket.destroy();
      }
    });
  });
}

describe("a request that never finishes arriving (real socket)", () => {
  const SHORT_TIMEOUT_MS = 600;
  let app: ReturnType<typeof buildApp>;
  /**
   * HOW RELEASE IS OBSERVED, and what the observation is worth.
   *
   * A handler still suspended inside `for await (const part of
   * request.parts())` has not released the busboy stream, and nothing
   * visible from OUTSIDE the process tells that apart from a handler that
   * finished: a fresh connection is served either way. Two things were
   * tried and rejected as proofs before this one -- "the server still
   * answers" (passes with requestTimeout removed entirely, measured) and
   * Fastify's onResponse hook (never fires for a request whose socket died
   * before the reply, also measured).
   *
   * So the iteration is observed directly, on a TEST-ONLY route that runs
   * the same `request.parts()` loop the real collector does, through the
   * same @fastify/multipart registration and the same iterator. What that
   * proves is the property the real routes depend on -- a timed-out
   * request's part iteration SETTLES rather than staying suspended -- not
   * the real route's own code, which is covered by the truncated-body
   * cases above. The mechanism is the shared one, which is why proving it
   * once is enough.
   */
  let drainOutcomes: string[];

  beforeEach(async () => {
    drainOutcomes = [];
    // The production timeout is five minutes, so the firing itself is
    // driven with a short one -- see BuildAppOptions.requestTimeoutMs. The
    // production VALUE, and the fact that it is actually in force rather
    // than silently raised to headersTimeout, are asserted at the top of
    // this file.
    app = buildApp({ logger: false, requestTimeoutMs: SHORT_TIMEOUT_MS });
    app.post("/__drain-probe", async (request) => {
      try {
        for await (const part of request.parts()) {
          if (part.type === "file") await part.toBuffer();
        }
        drainOutcomes.push("completed");
      } catch (err) {
        drainOutcomes.push(`settled: ${(err as { code?: string }).code ?? "no code"}`);
        throw err;
      }
      return { ok: true };
    });
    // A route whose body has already arrived and whose HANDLER is slow:
    // the blast-radius question a server-wide timeout has to answer.
    app.get("/__slow-handler", async () => {
      await new Promise((resolve) => setTimeout(resolve, SHORT_TIMEOUT_MS * 4));
      return { finished: true };
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
  });

  afterEach(async () => {
    await app.close();
  });

  /**
   * TERMINATION. Headers plus a fragment of a body, then silence. Before
   * this ticket the connection and a paused busboy stream stayed open with
   * no response, forever, on the UNAUTHENTICATED route -- measured still
   * open and silent at 6 seconds with nothing that would ever end it.
   *
   * TIMING, ticket 340ed9b. The inner guard used to be `SHORT_TIMEOUT_MS *
   * 10` (6,000ms) -- INSIDE vitest's own default 5,000ms per-test budget,
   * so it could never fire; the outer budget always won first and the
   * guard's specific "timed out waiting for an HTTP response" message was
   * unreachable. The DURABLE fact, from the mechanism rather than any one
   * sample: the 408 fires after `requestTimeoutMs` (600ms), but the
   * connection is not actually closed until Node's own
   * `connectionsCheckingInterval` sweep next runs -- also 600ms, since both
   * are `Math.min(default, 600)` in buildApp (src/app.ts:290-293) -- so
   * arrival is bounded at **600-1,200ms**, not a point value. Measured
   * quiet (no other vitest process running, `ps -eo pid,comm,args | awk
   * '$2 ~ /^node/ && /vitest/'` empty, load average checked low) as a
   * SAMPLE, not a bound -- five runs, 2026-12-29: whole-test totals of
   * 1,394/1,479/1,514/1,573/1,444ms, consistent with the mechanism bound
   * plus connect/write/parse overhead. (An earlier 2026-12-25 sample
   * reported 1,216-1,479ms; the ranges disagree only by ordinary
   * run-to-run variance, not because either measurement is wrong -- date
   * any sampled figure rather than trusting it as current.) There is no
   * deliberate sleep and no hoistable CPU burn here (unlike
   * db21f9b's resume-upload.test.ts fix -- TEST_DOCX is already built once
   * at module load, above), so there is nothing a bigger test budget would
   * buy. LOWERED the guard instead, to `SHORT_TIMEOUT_MS * 4` (2,400ms) --
   * reusing the same 2,400ms the sibling test below already waits on for
   * the identical underlying mechanism -- but that sibling's own comment
   * ("long enough for the timeout plus one sweep interval to have
   * passed") states a LOWER bound on how long it must sleep before
   * asserting, not a guard. This is an UPPER bound on how long to wait
   * before giving up. The same number is right for both only because both
   * derive from the same 1,200ms mechanism ceiling, doubled -- one as a
   * floor, one as a ceiling; it is not that one is precedent for the
   * other. 2,400ms sits comfortably inside the untouched
   * 5,000ms test budget (over 2,500ms of margin for connect/write/DB
   * overhead even against the slowest sample above) while still being
   * roughly 2x the mechanism's own upper bound, so a genuine hang is still
   * caught with this guard's own specific error rather than vitest's
   * generic one. Verified reachable: temporarily raising the test's own
   * `requestTimeoutMs` past the guard (so the 408 never arrives in time)
   * makes this test fail with "timed out waiting for an HTTP response" in
   * ~2.4s, not vitest's generic "Test timed out in 5000ms" -- see the
   * ticket report for the exact mutation and revert.
   */
  it("answers 408 and stops waiting", async () => {
    const socket = await connect(app);
    const buffered = { data: Buffer.alloc(0) };
    try {
      const whole = multipartBody([RESUME_PART]);
      const responsePromise = readOneResponse(socket, buffered, SHORT_TIMEOUT_MS * 4);
      await writeChunk(
        socket,
        Buffer.concat([
          requestHead({ url: "/onboarding/resume", contentLength: whole.length }),
          whole.subarray(0, 48),
        ]),
      );
      const response = await responsePromise;
      expect(response.statusCode).toBe(408);
      expect(await countResumeRows()).toBe(0);
    } finally {
      socket.destroy();
    }
  });

  /**
   * RELEASE. The timed-out request must not leave the handler suspended on
   * a multipart stream nobody will ever feed again. onResponse firing for
   * that request is the proof the iteration settled and the handler
   * returned -- see `endedRequests` above for why "the server still
   * answers" is not. A fresh connection being served normally straight
   * afterwards is asserted too, because a released stream is no use if the
   * listener has stopped accepting.
   *
   * TIMING, ticket 340ed9b. This test was left on vitest's default 5,000ms
   * budget while carrying a 2,400ms DELIBERATE sleep (below) plus a second,
   * real multipart upload round trip on a fresh connection afterwards --
   * the same "real-time cost inside a tight default budget" shape db21f9b
   * found flaky under CPU contention in resume-upload.test.ts, just without
   * a guard number written down to make the arithmetic obviously wrong.
   * Measured quiet: the sleep itself takes 2,403ms (it has to -- it is
   * waiting for the same requestTimeout-plus-sweep interval the previous
   * test observes directly, so this is not CPU burn to hoist out, unlike
   * db21f9b's zip-building fix). The whole test's finish time is a SAMPLE,
   * not a bound, and has been measured twice: 2,418-2,505ms (2026-12-25)
   * and 2,488-2,523ms across five quiet runs (2026-12-29) -- the two
   * disagree by tens of milliseconds, which is ordinary run-to-run
   * variance on top of the fixed 2,403ms sleep, not a misstatement either
   * time. Either way it leaves under 2,500ms of margin inside the old
   * 5,000ms budget for a test whose own ticket warns that exact margin is
   * what contention eats. RAISED the test's own budget instead of shrinking the
   * sleep, to `SHORT_TIMEOUT_MS * 25` (15,000ms) -- the same modest-headroom
   * number this repo already uses for genuinely real-time socket tests
   * (resume-upload.test.ts's `REAL_SOCKET_TEST_TIMEOUT_MS`), giving roughly
   * 6x headroom over the measured quiet total instead of under 2x. The
   * second `readOneResponse` call below passes 10,000ms explicitly
   * (ticket b4c254d made the parameter required and removed the default
   * that number used to come from) -- unchanged in value, and still
   * coherent for the same reason as before: that guard was already
   * incoherent against the old 5,000ms budget too, and is comfortably
   * under the new 15,000ms one, so there was nothing left to fix there
   * once the outer budget moved.
   */
  it(
    "releases the suspended part iteration, and keeps serving other connections",
    async () => {
      const stalled = await connect(app);
      const whole = multipartBody([RESUME_PART]);
      await writeChunk(
        stalled,
        Buffer.concat([
          requestHead({ url: "/__drain-probe", contentLength: whole.length }),
          whole.subarray(0, 48),
        ]),
      );
      expect(drainOutcomes).toEqual([]);
      // Long enough for the timeout plus one sweep interval to have passed.
      await new Promise((resolve) => setTimeout(resolve, SHORT_TIMEOUT_MS * 4));
      expect(drainOutcomes).toHaveLength(1);
      expect(drainOutcomes[0]).toMatch(/^settled: /);

      const fresh = await connect(app);
      const buffered = { data: Buffer.alloc(0) };
      try {
        // 10,000ms, explicit: see the test-level comment above for why
        // this value (what used to be readOneResponse's own default) is
        // coherent against this test's 15,000ms budget.
        const responsePromise = readOneResponse(fresh, buffered, 10_000);
        const body = multipartBody([RESUME_PART]);
        await writeChunk(
          fresh,
          Buffer.concat([
            requestHead({ url: "/onboarding/resume", contentLength: body.length }),
            body,
          ]),
        );
        const response = await responsePromise;
        expect(response.statusCode).toBe(200);
        expect(await countResumeRows()).toBe(1);
      } finally {
        fresh.destroy();
        stalled.destroy();
      }
    },
    SHORT_TIMEOUT_MS * 25,
  );

  /**
   * BLAST RADIUS. requestTimeout is a Node http.Server property, so it is
   * server-wide and there is no route-scoped version to choose instead.
   * This is what makes that acceptable: it bounds the RECEIVE phase only, so
   * a handler that takes longer than the timeout on an already-received
   * request is untouched. Measured the same way against a real socket rather
   * than argued from Node's documentation.
   *
   * TIMING, ticket 340ed9b. The inner guard, `SHORT_TIMEOUT_MS * 20`
   * (12,000ms), was already inside vitest's default 5,000ms budget --
   * unreachable, same defect as the first test above. Unlike that one,
   * this test's real cost is NOT small: `/__slow-handler` (in beforeEach)
   * deliberately sleeps `SHORT_TIMEOUT_MS * 4` (2,400ms) to stand in for a
   * slow handler, and that is the whole point of the test -- it exists to
   * prove a slow HANDLER is not cancelled, so shrinking that sleep would
   * weaken what the test demonstrates. Measured quiet, as a SAMPLE rather
   * than a bound: the response arrives at essentially exactly that 2,400ms
   * mark, test total 2,404-2,482ms on 2026-12-25 and 2,483-2,504ms across
   * five quiet runs on 2026-12-29 -- again tens of milliseconds apart,
   * ordinary run-to-run variance on top of the fixed 2,400ms sleep. Rather
   * than shrink the already-reasoned 12,000ms guard
   * (5x the deliberate sleep, generous headroom for the handler's wakeup
   * being delayed under event-loop contention, which is the realistic
   * failure mode for a timer-based wait, not a byte-level socket stall),
   * RAISED the test's own budget to `SHORT_TIMEOUT_MS * 25` (15,000ms,
   * matching the sibling test above) so the existing guard is reachable
   * with 3,000ms of margin left for the (trivial, no DB, no multipart body)
   * connect/write/parse overhead around it.
   */
  it(
    "does not cancel a request whose body already arrived, however slow its handler",
    async () => {
      const socket = await connect(app);
      const buffered = { data: Buffer.alloc(0) };
      try {
        const responsePromise = readOneResponse(socket, buffered, SHORT_TIMEOUT_MS * 20);
        await writeChunk(
          socket,
          Buffer.from(
            [
              "GET /__slow-handler HTTP/1.1",
              "Host: 127.0.0.1",
              "Connection: keep-alive",
              "",
              "",
            ].join("\r\n"),
          ),
        );
        const response = await responsePromise;
        expect(response.statusCode).toBe(200);
        expect(JSON.parse(response.body)).toEqual({ finished: true });
      } finally {
        socket.destroy();
      }
    },
    SHORT_TIMEOUT_MS * 25,
  );
});
