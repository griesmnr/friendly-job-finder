import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A real HTTP server on an ephemeral loopback port, for proving an adapter's
 * cancellation behavior against the REAL global `fetch` (ticket f62d62a),
 * not a stub that merely assumes fetch honors its signal.
 *
 * Every request is recorded SERVER-SIDE, with how it ended:
 *  - "answered": the server wrote the full response.
 *  - "cancelled": the client closed the connection before the response was
 *    written, i.e. the request was genuinely cancelled at the network level
 *    (what `fetch` does when its signal aborts), not abandoned while still
 *    running.
 *  - "pending": still waiting on its delay.
 *
 * `route(path)` decides each response: its delay, status, body and headers.
 */
export type RecordedRequest = {
  path: string;
  outcome: "pending" | "answered" | "cancelled";
};

export type Route = {
  delayMs?: number;
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
};

export type RecordingServer = {
  origin: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
};

/**
 * The REAL global `fetch`, wrapped only to record each call the moment the
 * adapter issues it. Pair with `startRecordingServer`: this is the
 * client-side count ("did the adapter START another request after the
 * abort?"), exact at any instant, while the server's count can lag a
 * request already on the wire under load. Requests still go over real HTTP.
 */
export function countingFetch(): { fetchImpl: typeof fetch; issued: string[] } {
  const issued: string[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    issued.push(String(input));
    return fetch(input, init);
  };
  return { fetchImpl, issued };
}

export async function startRecordingServer(
  route: (path: string) => Route,
): Promise<RecordingServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const record: RecordedRequest = { path: req.url ?? "", outcome: "pending" };
    requests.push(record);
    const answer = route(record.path);
    const timer = setTimeout(() => {
      res.writeHead(answer.status ?? 200, {
        "content-type": "application/json",
        ...answer.headers,
      });
      res.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
    }, answer.delayMs ?? 0);
    res.on("finish", () => {
      record.outcome = "answered";
    });
    res.on("close", () => {
      if (!res.writableFinished) {
        clearTimeout(timer);
        record.outcome = "cancelled";
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// --------------------------------------------------------------------------
// FixtureServer (ticket 7fa9495, ApplyBot epic 7dfa30b child #1): a SECOND
// server in this file, deliberately -- not a duplicate of the one above,
// and not a new server in a new file either (the ticket explicitly asked
// for neither). The difference is what each one's callers actually need:
//
// startRecordingServer's `route(path)` is called SYNCHRONOUSLY the instant
// a request arrives, before any body is read -- test/sources/rippling.test.ts
// and test/sources/smartrecruiters.test.ts (ticket f62d62a) depend on that
// exact timing to the microtask, to gate an abort on the instant a held
// request ARRIVES. Reading a body first would push that call past at least
// one tick and risk reordering those tests relative to each other -- for a
// behavior those tests do not need (they never send one).
//
// startFixtureServer's whole reason to exist is the opposite need: ApplyBot
// fixtures are form POSTs, so this one reads the FULL body before deciding
// anything, parses it (multipart/form-data or
// application/x-www-form-urlencoded) into named fields, and RECORDS that --
// method, path, headers, and the parsed fields -- before responding. That
// recording is the actual point of this ticket (see
// test/helpers/applybot-form-fixture.ts, which is the only caller): it is
// what lets a later test assert a submitted payload FIELD BY FIELD, and
// what makes a "received exactly one POST" assertion exact rather than
// approximate.
// --------------------------------------------------------------------------

/** A file field is recorded as a SUMMARY, never bytes: no test here needs
 * the bytes, and a resume's content has no business sitting in an
 * in-memory test array a second time (the same reasoning the design doc
 * applies to the real observer's calibration record, §5.4 -- "method, URL
 * and status only, never bodies"). */
export type FixtureFileField = { filename: string; contentType: string; size: number };
export type FixtureFieldValue = string | FixtureFileField;

export function isFixtureFileField(value: FixtureFieldValue): value is FixtureFileField {
  return typeof value !== "string";
}

export type FixtureRequest = {
  method: string;
  /** The PATHNAME only, query string stripped -- this is what `route()`
   * is called with, and what `requestsTo`/`lastRequest` match against.
   * (Ticket 7fa9495 review fix #5: an earlier version recorded the raw
   * request target, including any `?query`, while `route()` matched on
   * pathname alone -- a request to `/x?utm=1` then silently matched
   * nothing, which would have made a double-submit assertion against a
   * vendor that submits with a query string, e.g. Greenhouse's `?gh_jid=`
   * shape, count zero.) */
  path: string;
  /** The raw request-line target, verbatim, including any query string --
   * for the rare test that genuinely needs it. */
  rawUrl: string;
  headers: Record<string, string>;
  /** Parsed body fields for multipart/form-data and
   * application/x-www-form-urlencoded requests: the FIRST value received
   * for each field name. Empty for a GET, for any other content-type (see
   * `rawBody`), and if parsing failed (see `bodyParseError`).
   *
   * Ticket 7fa9495 review fix #4: a form can legitimately repeat a field
   * name -- this ticket's own Lever fixture has ten checkbox inputs named
   * `pronouns` plus an eleventh, free-text `pronouns` input, which is the
   * design doc's own example of "a checkbox group PLUS a free-text custom
   * field" (§2.1). `fields` alone collapsed every repeat to the LAST
   * value, silently. Use `allFields` for the complete list; this is kept
   * only as the convenient single-value accessor most fields actually
   * need. */
  fields: Record<string, FixtureFieldValue>;
  /** Every value received for each field name, in arrival order.
   * Single-valued fields are a one-element array. The one to use for
   * anything that might be a checkbox group or otherwise repeated. */
  allFields: Record<string, FixtureFieldValue[]>;
  /** The raw body text, ONLY when the content-type was something this
   * server doesn't parse into fields (e.g. JSON), there was a body at
   * all, and parsing didn't fail outright (see `bodyParseError`). Never
   * populated alongside a non-empty `fields`. */
  rawBody: string | null;
  /**
   * Set when the content-type claimed a form body but parsing it threw.
   * Ticket 7fa9495 review fix #3: an earlier version let that throw
   * become an unhandled rejection BEFORE the request was recorded or
   * answered at all -- so a "received zero POSTs" assertion, or an
   * "received exactly one POST" assertion, could both pass while a real,
   * malformed POST had actually arrived and the client was left hanging.
   * This server now always records and always answers; a non-null value
   * here is the signal that `fields`/`allFields` are empty because
   * parsing failed, not because the body was empty.
   */
  bodyParseError: string | null;
};

export type FixtureRoute = {
  status?: number;
  contentType?: string;
  body?: string | Buffer;
  headers?: Record<string, string>;
  delayMs?: number;
};

export type FixtureServer = {
  origin: string;
  requests: FixtureRequest[];
  /** The most recently recorded request whose method and path match, or
   * undefined if none yet -- the common shape every submit test wants
   * ("what did the fixture receive for the thing I just clicked"). */
  lastRequest: (method: string, path: string) => FixtureRequest | undefined;
  /** Every recorded request matching method and path, in arrival order --
   * what an exact-request-count assertion ("exactly one POST") uses. */
  requestsTo: (method: string, path: string) => FixtureRequest[];
  close: () => Promise<void>;
};

type ParsedFixtureBody = {
  fields: Record<string, FixtureFieldValue>;
  allFields: Record<string, FixtureFieldValue[]>;
  rawBody: string | null;
  bodyParseError: string | null;
};

/**
 * NEVER throws -- every exit is a value, including the "content-type said
 * form but the body wasn't one" case (review fix #3). A caller that let
 * this throw would, in practice, only ever let it throw AFTER the request
 * was already recorded and already answered, which is the one order that
 * matters here: a malformed body is informative, not fatal.
 */
async function parseFixtureBody(body: Buffer, contentType: string): Promise<ParsedFixtureBody> {
  const isFormBody =
    contentType.startsWith("multipart/form-data") ||
    contentType.startsWith("application/x-www-form-urlencoded");
  if (!isFormBody || body.length === 0) {
    return {
      fields: {},
      allFields: {},
      rawBody: body.length === 0 ? null : body.toString("utf8"),
      bodyParseError: null,
    };
  }
  try {
    // Node's native Request/FormData (undici) parses BOTH multipart and
    // urlencoded bodies -- no multipart-parsing dependency needed for a
    // test helper that only ever runs in this process.
    const request = new Request("http://fixture.invalid/", {
      method: "POST",
      headers: { "content-type": contentType },
      body,
    });
    const formData = await request.formData();
    const fields: Record<string, FixtureFieldValue> = {};
    const allFields: Record<string, FixtureFieldValue[]> = {};
    for (const [key, value] of formData.entries()) {
      const entry: FixtureFieldValue =
        typeof value === "string"
          ? value
          : { filename: value.name, contentType: value.type, size: value.size };
      if (!(key in fields)) fields[key] = entry; // the FIRST value only
      if (!allFields[key]) allFields[key] = []; // every value, in order
      allFields[key].push(entry);
    }
    return { fields, allFields, rawBody: null, bodyParseError: null };
  } catch (err) {
    return {
      fields: {},
      allFields: {},
      rawBody: body.toString("utf8"),
      bodyParseError: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function startFixtureServer(
  route: (method: string, path: string) => FixtureRoute,
): Promise<FixtureServer> {
  const requests: FixtureRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const method = req.method ?? "GET";
        const rawUrl = req.url ?? "";
        // The PATHNAME, stripped of any query string, ONCE -- this is the
        // single value both `route()` and `requestsTo`/`lastRequest` use
        // (review fix #5: a prior version stripped it for routing in a
        // DIFFERENT place than it recorded, so the two could disagree).
        const path = new URL(rawUrl, "http://fixture.invalid").pathname;
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(req.headers)) {
          if (value !== undefined) headers[key] = Array.isArray(value) ? value.join(", ") : value;
        }
        const body = Buffer.concat(chunks);
        const contentType = headers["content-type"] ?? "";
        const { fields, allFields, rawBody, bodyParseError } = await parseFixtureBody(
          body,
          contentType,
        );

        // Recorded BEFORE routing or responding, and UNCONDITIONALLY --
        // even when bodyParseError is set. Review fix #3: the previous
        // version parsed the body inline, with nothing recorded and
        // nothing answered until parsing succeeded, so a body that failed
        // to parse was never recorded, never answered, and surfaced only
        // as an unhandled promise rejection elsewhere -- which meant a
        // "received zero POSTs" (or "exactly one POST") assertion could
        // pass while a real POST had actually arrived.
        const record: FixtureRequest = {
          method,
          path,
          rawUrl,
          headers,
          fields,
          allFields,
          rawBody,
          bodyParseError,
        };
        requests.push(record);

        const answer = route(method, path);
        const timer = setTimeout(() => {
          res.writeHead(answer.status ?? 200, {
            "content-type": answer.contentType ?? "text/html; charset=utf-8",
            ...answer.headers,
          });
          res.end(answer.body ?? "");
        }, answer.delayMs ?? 0);
        res.on("close", () => clearTimeout(timer));
      })().catch((err: unknown) => {
        // Belt-and-braces, not the fix itself (parseFixtureBody above
        // already never throws): a handler that could still throw
        // unhandled would be worse than one that answers loudly.
        console.error("startFixtureServer: unexpected error handling a request", err);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end("fixture server error");
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const matches = (r: FixtureRequest, method: string, path: string) =>
    r.method === method && r.path === path;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    lastRequest: (method, path) => {
      for (let i = requests.length - 1; i >= 0; i--) {
        if (matches(requests[i], method, path)) return requests[i];
      }
      return undefined;
    },
    requestsTo: (method, path) => requests.filter((r) => matches(r, method, path)),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
