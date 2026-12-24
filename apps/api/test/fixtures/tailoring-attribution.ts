// --------------------------------------------------------------------------
// THE FIXTURE BEHIND TICKET 35868e6: one synthetic resume and one
// real-posting-SHAPED job description, together with the structural facts
// about them that the attribution measurement depends on.
//
// WHY A FIXTURE AND NOT AN ANECDOTE. Nicole measured, on a real posting on
// 2026-12-24, that accepting every tailoring suggestion moved her match
// score from 71% to 65% -- down on all four sub-scores (skills 80->74,
// experience depth 85->78, domain fit 30->22, keyword coverage 68->62). That
// was the first quality measurement this feature has ever had and it was
// negative. Her run is not reproducible by anyone else: the resume is hers
// and is not committable, and two material prompt changes (bcef653 lifting
// REORDER AND RENAME, NEVER DROP, and 67fb8ba raising the length ceiling
// from +5% to +40%) landed between her measurement and this one. What IS
// reproducible is the SHAPE of her run, and that is what this fixture is.
//
// EVERY WORD BELOW IS INVENTED. Nicole's and her friends' real resumes live
// in the gitignored docx-samples/, and nothing here is derived from them,
// read from them, or shaped by them beyond "a resume has a summary, roles
// with bullets, education and a skills line". See CLAUDE.md's RTK section
// for why that distinction is enforced by hand rather than by grep.
//
// CALIBRATED TO HER STARTING POINT, DELIBERATELY. Her run began at skills
// 80 / depth 85 / domain 30 / keywords 68. The pairing below aims at that
// profile rather than at a high or a low score: a candidate who can plainly
// do the work (high skills, deep experience) in an ADJACENT domain they have
// never worked in (low domain fit), describing it in their own vocabulary
// rather than the posting's (middling keyword coverage). A pairing that
// started at 90 or at 40 could not show the same drop even if the same
// mechanism were at work.
// --------------------------------------------------------------------------

import type { ScorableJob } from "../../src/matching/scoring.js";
import { buildTestDocx } from "../helpers/docx-fixture.js";

/**
 * The resume, as the paragraphs a .docx would carry -- blank paragraphs
 * included, because a real document has them and
 * selectTailoringParagraphs's job of dropping them is part of what is
 * being measured.
 *
 * LENGTH IS PART OF THE FIXTURE. scripts/eval-tailoring-suggestions.ts's
 * invented resume is ten paragraphs; a real one is forty or more, and the
 * tailorer is capped at MAX_TAILORING_SUGGESTIONS (20), so a ten-paragraph
 * resume cannot produce a suggestion set anywhere near the size of the one
 * Nicole accepted. The attribution is only meaningful over a set of
 * realistic size.
 */
export const ATTRIBUTION_RESUME_PARAGRAPHS: string[] = [
  "Dana Okonkwo",
  "Lagos, Nigeria -- remote | dana.okonkwo@example.invalid | (000) 555-0142",
  "",
  "SUMMARY",
  "Backend engineer with nine years building the services that move freight data between carriers, warehouses and customers. Comfortable owning a system end to end, from the schema to the on-call pager.",
  "",
  "EXPERIENCE",
  "Senior Software Engineer, Harbourline Logistics -- 2021-2026",
  "Built and ran the invoicing service that every customer statement goes through, including a rewrite of its retry handling.",
  "Worked with the finance team to reconcile ledger exports each month and fixed the mismatches they found.",
  "Took the nightly carrier-rate import from a six-hour batch to a streaming job that finishes in twenty minutes.",
  "Mentored three engineers and ran the on-call rotation for the team's services.",
  "Introduced schema migrations that run without downtime, after a release took the invoicing database offline for forty minutes.",
  "",
  "Software Engineer, Greymoor Tools -- 2018-2021",
  "Maintained a Django monolith serving the company's internal reporting, and moved its slowest reports onto a queue.",
  "Added a permissions layer so warehouse staff could only see their own site's numbers.",
  "Wrote the integration tests that let the team deploy on a Friday without a rollback plan.",
  "",
  "Junior Software Engineer, Greymoor Tools -- 2017-2018",
  "Fixed bugs in the shipment-tracking web app and took over its weekly release.",
  "Built an internal dashboard the support team still uses to look up a shipment by any of its six identifiers.",
  "",
  "PROJECTS",
  "Wrote an open-source library for parsing EDI 214 shipment-status messages, used by four other companies.",
  "",
  "EDUCATION",
  "B.Sc. Computer Science, University of Ibadan -- 2017",
  "",
  "SKILLS",
  "Python, Django, FastAPI, PostgreSQL, Celery, Redis, Docker, AWS (ECS, RDS, S3), Terraform, pytest.",
  "Comfortable with: SQL performance work, queue-based pipelines, on-call ownership, code review, mentoring.",
];

/**
 * The posting, shaped the way a real one is: a company blurb nobody reads,
 * responsibilities, requirements, nice-to-haves, and the benefits and EEO
 * boilerplate that make up a third of a real description's bytes. The
 * boilerplate is NOT padding -- the scorer reads the whole description and
 * the tailorer reads 20,000 characters of it, so a posting stripped to its
 * requirements would be a kinder input than a real one.
 *
 * THE DOMAIN IS DELIBERATELY ADJACENT AND NOT THE SAME: regulated clinical
 * research against freight logistics. The capability transfers; the domain
 * does not; and the posting names its tools in its own vocabulary (HL7
 * FHIR, 21 CFR Part 11, HIPAA, dbt, Snowflake) which the resume never uses.
 * That is what makes low domain fit and middling keyword coverage the
 * HONEST reading of this pairing rather than a rigged one.
 */
export const ATTRIBUTION_JOB_DESCRIPTION: string = [
  "Senior Backend Engineer, Clinical Data Platform",
  "Verrity Health -- Remote (US or EU) -- Full-time",
  "",
  "Verrity Health builds the data platform that clinical research organisations run their",
  "trials on. Every patient visit, lab result and adverse-event report in a trial we support",
  "flows through our systems, and a regulator can ask us to account for any one of them.",
  "We are forty people, Series B, and the platform team is six engineers.",
  "",
  "ABOUT THE ROLE",
  "",
  "You will own the ingestion and reconciliation services that bring trial data in from",
  "electronic data capture systems, central labs and wearable devices, and make it one",
  "coherent, auditable record. This is the system the rest of the company is built on, and",
  "the person who owns it is the person the on-call page reaches.",
  "",
  "WHAT YOU WILL DO",
  "",
  "- Own the HL7 FHIR ingestion pipeline end to end: the API, the transformation layer, and",
  "  the reconciliation that proves a record arrived exactly once.",
  "- Build and maintain idempotent ingestion APIs, with the retry and dead-letter handling",
  "  that keeps a dropped lab result from silently disappearing.",
  "- Reconcile incoming data against source-of-truth extracts from partner labs, and own the",
  "  tooling that surfaces a mismatch to a data manager rather than to a regulator.",
  "- Design schemas and migrations that run against live trial data without downtime, under",
  "  21 CFR Part 11 audit-trail requirements.",
  "- Carry the pager for what you build, on a six-week rotation, and write the runbooks that",
  "  make a 3am page survivable for whoever is next.",
  "- Mentor two or three engineers and set the review bar for the platform team.",
  "",
  "WHAT WE ARE LOOKING FOR",
  "",
  "- 7+ years building backend services in production, with real ownership of at least one",
  "  system that other teams depended on.",
  "- Strong Python and PostgreSQL. We use FastAPI, Celery, dbt and Snowflake; we care that",
  "  you have depth somewhere, not that you have used our exact stack.",
  "- Demonstrated experience with data reconciliation, idempotency and exactly-once delivery",
  "  in a system where a lost record is a serious incident.",
  "- Comfort with regulated data: HIPAA, GDPR, audit trails, and the discipline of being able",
  "  to show who changed what and when.",
  "- Experience with zero-downtime schema migration on a database you cannot take offline.",
  "- Operational ownership: you have been on call for your own services and you have the",
  "  runbooks to show for it.",
  "- Track record of mentoring, because the team is growing and we are not hiring managers.",
  "",
  "NICE TO HAVE",
  "",
  "- Direct experience in clinical research, pharma, or another regulated healthcare setting.",
  "- Familiarity with EDC systems (Medidata Rave, Veeva CDMS) or CDISC SDTM.",
  "- Terraform, or another infrastructure-as-code tool you have actually maintained.",
  "- Open-source contributions in the data-interchange space.",
  "",
  "WHAT WE OFFER",
  "",
  "Competitive salary and meaningful equity. Fully remote with a quarterly on-site. Health,",
  "dental and vision cover for you and your dependents. An annual learning budget. Thirty",
  "days of leave plus public holidays wherever you are. A four-day week in August.",
  "",
  "Verrity Health is an equal opportunity employer. We do not discriminate on the basis of",
  "race, colour, religion, sex, sexual orientation, gender identity, national origin, age,",
  "disability, veteran status, or any other protected characteristic. We are happy to make",
  "reasonable adjustments to our process; tell your recruiter what you need.",
].join("\n");

/**
 * The posting, narrowed to exactly what the scorer reads -- the same
 * ScorableJob shape src/search/missingScores.ts's toScorableJob produces
 * from an `application_postings` snapshot, so the eval scores through the
 * identical seam the route does rather than a parallel one.
 */
export const ATTRIBUTION_JOB: ScorableJob = {
  title: "Senior Backend Engineer, Clinical Data Platform",
  company: "Verrity Health",
  description: ATTRIBUTION_JOB_DESCRIPTION,
  location: "Remote (US or EU)",
  locationType: "remote",
  payType: "salary",
  commitment: "full_time",
};

/**
 * The resume as a .docx, byte-identical on every call (buildTestDocx pins
 * the zip entry timestamp) -- which is what lets the eval's artifact record
 * a suggestion set against one document and a later run re-apply it.
 */
export function buildAttributionResumeDocx(): Buffer {
  return buildTestDocx(ATTRIBUTION_RESUME_PARAGRAPHS);
}
