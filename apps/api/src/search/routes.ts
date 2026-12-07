import type { SearchStatusResponse, SearchTriggerResponse } from "@friendly-job-finder/shared";
import type { FastifyInstance } from "fastify";
import { requireSession } from "../auth/session.js";
import { findLatestCompletedSearchRunForUser } from "../db/queries.js";
import type { SearchScheduler } from "./scheduler.js";

/**
 * Live search HTTP wiring (ticket 395fabc, epic c8d2314): the trigger and
 * status endpoints around src/search/run.ts's runJobSearch, which has no
 * route of its own. Both routes require a session (requireSession), same
 * as every other authenticated route in this app.
 *
 * DESIGN CHOICE, per the ticket's "your call, document it": GET
 * /search/status is its OWN route, not a field bolted onto an existing
 * one. This mirrors the precedent GET /preferences/suggested-titles set
 * (ticket c025609) rather than folding into GET /preferences:
 *  - It is polled on its own cadence (the ticket's acceptance criteria;
 *    the frontend poller is ticket 3, not built here) while the search
 *    runs, independent of whatever cadence (if any) a preferences or
 *    dashboard page polls at.
 *  - GET /preferences answers "what is saved", a pure read with no
 *    runtime state attached to it elsewhere in this app; bolting
 *    "is a background job running" onto it would be the odd one out.
 *  - It keeps this ticket's diff isolated to a new module
 *    (src/search/*.ts) that does not touch src/preferences/routes.ts at
 *    all, which only widens the risk surface for no benefit here.
 */
export interface SearchRouteOptions {
  searchScheduler: SearchScheduler;
}

export function registerSearchRoutes(app: FastifyInstance, options: SearchRouteOptions): void {
  /**
   * Fire-and-forget trigger ("Run search now", epic c8d2314's design):
   * starts a search run for the signed-in user in the background and
   * answers 202 immediately, without waiting for it to finish -- the
   * run's outcome is read back later via GET /search/status.
   *
   * 409 if a search is already running for this user (checked
   * synchronously inside SearchScheduler.trigger(), race-proof against
   * concurrent requests -- see its doc comment) rather than queuing a
   * second run or restarting the first.
   *
   * Always triggers a 'manual' run: the only other SearchRunTrigger value
   * ('scheduled') is a schema placeholder for a later automatic-runs
   * preference (epic c8d2314) that has no caller yet, and this route is
   * exactly the "Run search now" button's manual trigger.
   */
  app.post("/search/run", { preHandler: requireSession }, async (request, reply) => {
    const user = request.authUser as NonNullable<typeof request.authUser>;

    const started = options.searchScheduler.trigger(user.id, "manual");
    if (!started) {
      return reply.code(409).send({
        error: "search_already_running",
        message: "A search is already running for this account.",
      });
    }

    const response: SearchTriggerResponse = { started: true };
    return reply.code(202).send(response);
  });

  /**
   * Whether a search is running right now for the signed-in user
   * (SearchScheduler.isRunning, an in-process check -- see its doc
   * comment for why this is not a database read), plus their most recent
   * COMPLETED run's summary (findLatestCompletedSearchRunForUser): when it
   * ran, what triggered it, how many new applications it found, and each
   * selected source's result including any failures. `lastRun` is null
   * for a user who has never completed a run.
   *
   * Never 404s and never waits on anything: like GET
   * /preferences/suggested-titles, this answers immediately with
   * whatever is already true/stored, and the in-progress run (if any) is
   * read back on a LATER poll once it finishes.
   */
  app.get("/search/status", { preHandler: requireSession }, async (request) => {
    const user = request.authUser as NonNullable<typeof request.authUser>;

    const running = options.searchScheduler.isRunning(user.id);
    const lastRun = await findLatestCompletedSearchRunForUser(user.id);

    const response: SearchStatusResponse = {
      running,
      lastRun:
        lastRun === null
          ? null
          : {
              id: lastRun.id,
              triggeredBy: lastRun.triggeredBy,
              startedAt: lastRun.startedAt.toISOString(),
              // Non-null assertion is sound: findLatestCompletedSearchRunForUser
              // only ever returns a row whose completed_at IS NOT NULL.
              completedAt: (lastRun.completedAt as Date).toISOString(),
              newApplicationCount: lastRun.newApplicationCount,
              sources: lastRun.sourceResults,
              error: lastRun.error,
            },
    };
    return response;
  });
}
