import type { ApplicationStatus } from "@friendly-job-finder/shared";
import { type EmailCategory, isEmailCategory } from "../classifier.js";

/**
 * WHAT ONE EMAIL'S CATEGORY SAYS AN APPLICATION'S STATUS IS.
 *
 * Its own module, two functions long, for one reason: both halves of the scan
 * need it and they must not disagree. ./scan.ts applies it when an email
 * CREATES an application; ./status-updates.ts applies it when an email
 * UPDATES one that already exists. A copy in each would be two answers to
 * "what does this email mean", and Nicole's one-button decision rests on
 * there being one ("same email, same classification, same cost").
 *
 * ./scan.ts re-exports `statusForCategory` so its existing importers
 * (./routes.ts, the tests) are unchanged by the move.
 */

/**
 * THE STATUS AN EMAIL ABOUT AN APPLICATION IMPLIES.
 *
 * Only `application_rejection` moves off the floor, and it has to: 27 of the
 * 126 rows in Nicole's real tracker export are rejections (ce48a37's
 * ground-truth note), so reading them as 'applied' would misreport a fifth of
 * her history as live.
 *
 * THE DEFAULT BRANCH IS REACHABLE, which is why it is written as one.
 * `category` is the LEADING category while the applied/not-applied verdict
 * comes from the SUM over the applied side, so a reply spread 24/23/23 across
 * the three applied categories and 30 on `other` is confidently an
 * application whose leading category is not one. 'applied' is the honest floor
 * there: an application was made, and nothing says it was rejected.
 *
 * Note what this does NOT try to produce: `heard_back`, `interviewing` or
 * `offer`. The classifier folds an interview invitation into
 * `application_confirmation` on purpose (see EMAIL_CATEGORIES), so there is
 * no category that could justify those, and inventing one here would be this
 * module claiming a reading the classifier never made.
 */
export function statusForCategory(category: EmailCategory): ApplicationStatus {
  return category === "application_rejection" ? "rejected" : "applied";
}

/**
 * The same thing for a category as STORED -- `email_import_messages.category`
 * is plain text with only a non-empty CHECK on it.
 *
 * THE ONE NARROWING POINT, and it falls back rather than throwing: a row
 * written by a build that knew a category this one does not must not take
 * down a scan's whole response. An unrecognised category reads as `other`,
 * which maps to 'applied', which the transition rule then refuses for any
 * application already at 'applied' or beyond -- the safe direction.
 */
export function statusForStoredCategory(category: string): ApplicationStatus {
  return statusForCategory(isEmailCategory(category) ? category : "other");
}
