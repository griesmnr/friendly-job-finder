import type { Request, Response } from "playwright";
import type { SubmitMatcher } from "../ats/types.js";
import type { SubmissionPage } from "./types.js";

/**
 * DESIGN §5.4'S SUBMISSION OBSERVER (ticket 98c9697, child #8).
 *
 * What the employer's server actually said, recorded off the wire, because
 * "the HTTP response is what the employer's server actually produced; the
 * post-submit DOM is a client-rendered state a redesign can alter at will."
 *
 * TWO ORDERING RULES, which §5.4 says belong in the same comment block as
 * the boundary commit itself:
 *
 *   - The listener is attached in `fill` (§5.1 step 10), BEFORE the
 *     boundary commits. Attaching it after the click loses the response;
 *     attaching it inside `submit` is also correct but puts avoidable code
 *     on the irreversible side. ./fill.ts attaches it as its last act and
 *     ./submit.ts REFUSES TO CLICK if no observer is attached -- a refusal
 *     on the safe side of the boundary.
 *   - The click is the LAST statement that can cause an outbound request.
 *     Everything after it only reads.
 *
 * NEVER A BODY. The record is "method, URL and status only -- never
 * bodies, which may contain the user's answers and must not be stored a
 * second time" (§5.4). A matcher's `bodyPattern` is therefore evaluated
 * HERE, against the live request, and what survives is one boolean. The
 * request body never enters a field, a log line or a database row.
 *
 * A QUERY STRING IS PART OF A URL AND IS NOT A BODY, and this is the one
 * place that distinction could go wrong: Greenhouse's embedded boards
 * carry `?gh_jid=`, which is why the URL is recorded. A vendor that put an
 * answer in a query parameter would put it in this record -- no measured
 * vendor does, every measured submit is a POST with a body, and the
 * alternative (storing a path with no query) would make the calibration
 * record useless for the one vendor that needs it most.
 */

/** One non-GET request the observer saw. The whole durable record. */
export interface ObservedRequest {
  method: string;
  url: string;
  /** Null when the request never completed -- a failure, or still in flight. */
  status: number | null;
  /** The `Location` response header, where there was one. Never a body. */
  location: string | null;
  /**
   * Did this request match the adapter's declared submit matcher? Computed
   * at observation time so a `bodyPattern` can be applied to a body that is
   * then thrown away. Null when the adapter declared no matcher at all.
   */
  matchedSubmitEndpoint: boolean | null;
}

export interface SubmissionObserver {
  /** Every non-GET request seen so far, in arrival order. */
  observed(): readonly ObservedRequest[];
  /**
   * Resolves once a request matching the declared matcher has COMPLETED,
   * or the timeout expires -- whichever first. Never rejects: a timeout is
   * one of §5.4's unknowns, not an error, and the caller is past the
   * boundary where a throw would say less than a verdict does.
   */
  settle(timeoutMs: number): Promise<void>;
  /** Detaches the page listeners. Safe to call twice. */
  dispose(): void;
}

/**
 * Attached observers, keyed by the page they watch.
 *
 * A WEAKMAP AND NOT A FIELD ON `PreparedApplication`: the prepared
 * application is built in `plan`, which runs before any listener should
 * exist, and it is also the object the worker passes around opaquely. The
 * observer belongs to the PAGE's lifetime, which is exactly what a WeakMap
 * keyed on the page expresses -- and it means `submit` cannot be handed a
 * prepared application carrying an observer for some other page.
 */
const OBSERVERS = new WeakMap<SubmissionPage, SubmissionObserver>();

export function observerFor(page: SubmissionPage): SubmissionObserver | undefined {
  return OBSERVERS.get(page);
}

/**
 * Installs the observer for this page, replacing (and disposing) any
 * earlier one -- `fill` is freely retriable, so a second attempt on the
 * same page must not stack a second set of listeners.
 */
export function installSubmissionObserver(
  page: SubmissionPage,
  matcher: SubmitMatcher | null,
): SubmissionObserver {
  OBSERVERS.get(page)?.dispose();

  const observed: ObservedRequest[] = [];
  /** Requests we have seen START, by the Playwright object, so a response can find its entry. */
  const entries = new Map<Request, ObservedRequest>();
  let settled: (() => void) | null = null;
  /**
   * Has a request matching the declared matcher finished -- answered OR
   * failed? Tracked separately from the record, because a FAILED match
   * leaves `status: null` (§5.4's "a matching request that never
   * completed") and so cannot be recognised by reading the record back.
   * Without this, a failed submit would wait out the whole timeout before
   * reaching the same unknown verdict.
   */
  let matchedSettled = false;

  function matches(request: Request): boolean | null {
    if (matcher === null) return null;
    if (request.method().toUpperCase() !== matcher.method) return false;
    let url: URL;
    try {
      url = new URL(request.url());
    } catch {
      return false;
    }
    if (!matcher.originPattern.test(url.origin)) return false;
    if (!matcher.pathPattern.test(url.pathname)) return false;
    if (matcher.bodyPattern !== undefined) {
      // THE ONLY READ OF A BODY IN THIS FILE, and nothing it returns is
      // kept -- what survives is the boolean this function returns.
      // `postData()` can be null (Playwright cannot always reproduce a
      // request's body), and a null body is NOT treated as a match: a
      // matcher that asked for a body predicate and could not evaluate it
      // has not matched, which keeps condition 1 fail-closed.
      const body = request.postData();
      if (body === null) return false;
      if (!matcher.bodyPattern.test(body)) return false;
    }
    return true;
  }

  const onRequest = (request: Request): void => {
    if (request.method().toUpperCase() === "GET") return;
    const entry: ObservedRequest = {
      method: request.method().toUpperCase(),
      url: request.url(),
      status: null,
      location: null,
      matchedSubmitEndpoint: matches(request),
    };
    entries.set(request, entry);
    observed.push(entry);
  };

  const onResponse = (response: Response): void => {
    const entry = entries.get(response.request());
    if (entry === undefined) return;
    entry.status = response.status();
    // `headers()` is the lower-cased, already-joined view; `location` is
    // the only one read, and §5.4 condition 2 is the only reason it is.
    entry.location = response.headers().location ?? null;
    if (entry.matchedSubmitEndpoint === true) {
      matchedSettled = true;
      settled?.();
    }
  };

  const onRequestFailed = (request: Request): void => {
    // Left with `status: null` deliberately: §5.4 lists "a matching request
    // that never completed" among its unknowns, and a failed request is
    // exactly that. Recording a synthetic status here would invent evidence.
    if (entries.get(request)?.matchedSubmitEndpoint === true) {
      matchedSettled = true;
      settled?.();
    }
  };

  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);

  let disposed = false;
  const observer: SubmissionObserver = {
    observed: () => observed,
    settle(timeoutMs: number): Promise<void> {
      // Already have a finished match? Do not wait at all.
      if (matchedSettled) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const timer = setTimeout(finish, timeoutMs);
        function finish(): void {
          clearTimeout(timer);
          settled = null;
          resolve();
        }
        settled = finish;
      });
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      settled = null;
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("requestfailed", onRequestFailed);
      if (OBSERVERS.get(page) === observer) OBSERVERS.delete(page);
    },
  };
  OBSERVERS.set(page, observer);
  return observer;
}
