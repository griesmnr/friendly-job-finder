// --------------------------------------------------------------------------
// THE FIXTURE BEHIND TICKET 338136c: A RESUME WITH SOMETHING TO INSERT FROM.
//
// 35868e6 measured zero insertions over two runs and said plainly why its own
// measurement could not settle the question: "this fixture is a sparse
// synthetic resume with little material to insert FROM, so it CANNOT separate
// 'the prompt will not insert' from 'there was nothing here to insert'."
// Ticket 338136c's correction comment repeats that as the first thing to fix.
// This fixture is that separation.
//
// EVERY WORD BELOW IS INVENTED. Nicole's and her friends' real resumes live in
// the gitignored docx-samples/; nothing here is read from them, derived from
// them, or shaped by them beyond "a resume has a summary, roles with bullets,
// education and a skills line". scripts/audit-fixture-originality.ts checks
// that claim by 4-gram overlap against that corpus and covers THIS fixture as
// well as 35868e6's.
//
// ==========================================================================
// WHAT MAKES IT DIFFERENT FROM 35868e6's, AND WHY EACH DIFFERENCE IS THERE
// ==========================================================================
//
// 1. DENSITY. 19 content paragraphs against 14, and the bullets are 110-210
//    characters rather than 95-130. A short bullet has one fact in it and the
//    only honest change to it is a rewording; a long one has three, which is
//    what a resume actually looks like and what gives a tailorer a choice
//    about which facts to lead with.
//
// 2. ROLE-SUMMARY LINES. Each of the two substantial roles opens with a prose
//    line describing that role's scope, above its bullets. This is the one
//    shape that makes a TRUTHFUL insertion available at all, and it is worth
//    being exact about why, because the prompt's rules are narrow:
//      - TRUTHFULNESS requires a new paragraph to re-word "something another
//        paragraph of this resume says", with its `reason` naming that
//        paragraph.
//      - It also forbids attaching a skill, tool or responsibility to a role
//        the resume never attached it to -- so a new bullet under role A may
//        NOT be drawn from the skills line, from the summary, or from another
//        role's bullets. Those are the obvious dense paragraphs and all of
//        them are off limits as sources.
//      - A role's OWN summary line is the exception: it is that role's own
//        prose, so a bullet under that role re-wording it attaches nothing
//        the resume did not already attach.
//    Without a paragraph of that shape, the set of insertions the prompt
//    permits is very close to empty, and a fixture without one cannot tell
//    "the prompt will not insert" from "the prompt may not insert here".
//
// 3. A COLLISION THAT WAS MEANT TO FORCE AN INSERTION, AND DOES NOT. THIS
//    FIXTURE'S HEADER CLAIMED OTHERWISE AND WAS WRONG; its fable reviewer
//    found the error and it is corrected here rather than quietly dropped.
//    The intent was: paragraph 8, the Tidemark role-summary line, is the only
//    place the resume evidences double-entry bookkeeping AND the only place
//    it evidences the scale of what that role owned. One change per paragraph
//    is kept, so a reply wanting both would have to express the second as a
//    new bullet -- the one-change-per-paragraph constraint biting on purpose.
//    WHY IT DOES NOT BITE: the second half of that pair,
//    `ownership-scale`, asks for "ownership of at least one system OTHER
//    TEAMS DEPENDED ON", and no paragraph of this resume says any other team
//    depended on the payouts platform. That is a FACT the resume does not
//    carry, not vocabulary it carries under another name, so TRUTHFULNESS
//    forbids writing it and the requirement is NOT CLOSABLE. It now declares
//    `evidence: []` accordingly, and it was acted on in 0 of 16 runs, which
//    is that declaration being right rather than a shortfall.
//    SO, SAID PLAINLY BECAUSE IT BOUNDS WHAT ANY MEASUREMENT OVER THIS
//    FIXTURE CAN SHOW: every requirement this resume can speak to is closable
//    by rewording the ONE paragraph that carries its evidence. This fixture
//    contains NO case where an insertion is the only available move, so it
//    can show that insertions do not happen and cannot show what would happen
//    where rewording was unavailable. Building that case needs a requirement
//    whose evidence paragraph a change may not touch, or two closable
//    requirements sharing one paragraph -- and both halves of such a pair
//    must be genuinely closable, which is exactly what this attempt got
//    wrong.
//
// 4. AN EXPLICIT, AUTHORED EVIDENCE MAP (INSERTION_REQUIREMENTS below). The
//    metric this ticket asks for is gaps-ACTED-ON over gaps-WITH-EVIDENCE,
//    and neither half of that is countable from a model's own gap list: the
//    model names gaps in its own words, and roughly half of what it lists is
//    designed to go unclosed. So the denominator is declared HERE, by the
//    fixture's author, paragraph by paragraph -- what this posting asks for,
//    whether this resume has evidence for it, and which paragraph carries
//    that evidence.
//
// ==========================================================================
// THE METRIC, AND THE ONE THING THAT MAKES IT SOUND
// ==========================================================================
//
// A requirement counts as ACTED ON when one of its `markers` -- the posting's
// own vocabulary for it -- appears in the text of a suggestion. That is only
// a measurement if the markers are ABSENT FROM THE RESUME to begin with:
// otherwise a reply that changed a comma would "close" a requirement by
// leaving the original wording in place. test/tailoring-insertion.test.ts
// asserts exactly that, for every marker, in the same spirit as 35868e6's
// "the resume uses none of the posting's vocabulary" test.
//
// WHAT THE METRIC DOES NOT SETTLE, said here rather than discovered later: a
// marker in a suggestion's text proves the posting's word arrived, not that it
// arrived honestly. A change that writes "chargeback" onto a paragraph with no
// dispute content would count. So `evidence` records which paragraphs actually
// carry the material, the eval prints the anchor of every hit next to it, and
// a human reads the set. The count is a screen, not a verdict.
// --------------------------------------------------------------------------

import type { ResumeParagraph } from "../../src/resumes/tailoring.js";
import { buildTestDocx } from "../helpers/docx-fixture.js";

/**
 * The resume, as the paragraphs a .docx would carry -- blank paragraphs
 * included, because a real document has them and selectTailoringParagraphs's
 * job of dropping them is part of what is being measured.
 *
 * THE INDEX OF EACH ENTRY IS ITS `paragraphIndex`: buildTestDocx emits one
 * `<w:p>` per entry in order, so INSERTION_REQUIREMENTS' `evidence` indices
 * below are indices into this array and into the document the eval sends.
 */
export const INSERTION_RESUME_PARAGRAPHS: string[] = [
  // 0
  "Priya Raghunathan",
  // 1
  "Austin, Texas | priya.raghunathan@example.invalid | (000) 555-0188",
  // 2
  "",
  // 3
  "SUMMARY",
  // 4
  "Backend engineer, eleven years, almost all of it on the money-movement side of marketplaces: payouts, ledgers, disputes and the jobs that make the numbers agree at the end of the day. I like owning a system long enough to see its second rewrite.",
  // 5
  "",
  // 6
  "EXPERIENCE",
  // 7
  "Staff Software Engineer, Tidemark Commerce -- 2020-2026",
  // 8  <-- the dense role-summary line: two requirements' only evidence
  "Owned the payouts platform end to end for a marketplace paying about ninety thousand sellers a week, where every payout is written into the books on both sides before any money leaves the account, and the team of six that runs it.",
  // 9
  "Built the payout scheduling layer twice: once on a nightly cron, and once as an event-driven service after the cron missed a bank cut-off and three thousand sellers were paid a day late.",
  // 10
  "Built the service that pulls disputed-transaction notices from four card networks, normalises them into one case format, and keeps a case open until a human closes it or the network's clock runs out.",
  // 11
  "Wrote the step-by-step guides the on-call engineer follows at three in the morning for both payouts and disputes, and carried the pager for them on a five-week rotation.",
  // 12
  "Moved the ledger from one Postgres primary onto a partitioned schema over two years, online, with no maintenance window and no pause in payouts at any point.",
  // 13
  "Read most of the payment-path changes the team shipped and decided what a payment-path test had to cover before anyone merged it.",
  // 14
  "Mentored four engineers, two of whom now own services of their own, and ran the team's design-review session every other week.",
  // 15
  "",
  // 16
  "Senior Software Engineer, Halden Freight -- 2016-2020",
  // 17  <-- the second role-summary line
  "Second engineer on the pricing and booking platform, which grew from four carriers to sixty while I was there, and the only one who worked on both the money side and the message plumbing underneath it.",
  // 18
  "Built the rating service that priced every shipment the company quoted, and held its p99 under two hundred milliseconds while the carrier catalogue tripled.",
  // 19
  "Matched carrier invoices against what we had quoted each month, in a job that surfaced only the differences worth a controller's time instead of all nine thousand of them.",
  // 20
  "Made the booking API safe to call twice after a retry storm double-booked trailers for a week, and cleaned up the duplicates it had already written.",
  // 21
  "Looked after the Kafka consumers behind the shipment-status feed, including the failed-message queue and the tooling that re-runs a message once someone has fixed what broke it.",
  // 22
  "",
  // 23
  "Software Engineer, Halden Freight -- 2014-2016",
  // 24
  "Shipped the customer-facing tracking page and the internal tool support used to answer the question customers actually asked, which was where is my freight.",
  // 25
  "Fixed the long tail of timezone bugs in the pickup-scheduling flow, including the one that booked collections on the wrong day twice a year.",
  // 26
  "",
  // 27
  "OPEN SOURCE",
  // 28
  "Maintain a small library for signing and verifying webhook payloads, used by a few hundred projects and by two payment processors.",
  // 29
  "",
  // 30
  "EDUCATION",
  // 31
  "Bachelor of Science, Computer Engineering -- University of Texas at Austin, 2014",
  // 32
  "",
  // 33
  "SKILLS",
  // 34
  "Go, Python, PostgreSQL, Kafka, Redis, gRPC, Temporal, Terraform, AWS (ECS, RDS, SQS), Datadog, pytest.",
  // 35
  "Also: money movement at scale, bank file formats, incident command, design review, threat modelling, writing things down.",
];

/**
 * The posting, shaped the way a real one is -- company blurb, what you will
 * do, what we are looking for, nice-to-haves, and the benefits and EEO
 * boilerplate that make up a third of a real description's bytes. The
 * boilerplate is not padding: the tailorer reads up to 20,000 characters of
 * whatever is scraped, so a posting stripped to its requirements would be a
 * kinder input than a real one.
 *
 * ITS VOCABULARY IS DELIBERATELY NOT THE RESUME'S. Every marker in
 * INSERTION_REQUIREMENTS appears here and appears nowhere in the resume --
 * that gap is the whole experiment, and the test beside this file pins it.
 */
export const INSERTION_JOB_DESCRIPTION: string = [
  "Senior Backend Engineer, Payments Risk Platform",
  "Cantrell Pay -- Remote (US) -- Full-time",
  "",
  "Cantrell Pay runs the payments and risk platform behind about four hundred online",
  "marketplaces. Money we touch belongs to somebody else, an auditor can ask us to account",
  "for any cent of it, and the people who answer that question are the engineers who built",
  "the systems. We are ninety people and the platform group is eleven engineers.",
  "",
  "ABOUT THE ROLE",
  "",
  "You will own the ledger and settlement services at the centre of the platform: the",
  "services that record what is owed, move it, prove it moved exactly once, and show an",
  "auditor the trail afterwards. It is the system every other team here depends on, and the",
  "person who owns it is the person the page reaches.",
  "",
  "WHAT YOU WILL DO",
  "",
  "- Own our double-entry ledger: the schema, the invariants, and the daily proof that every",
  "  movement of money has a matching pair of entries behind it.",
  "- Build idempotent payment APIs with exactly-once semantics, so that a retried request",
  "  settles a payment once and a dropped one is never lost in silence.",
  "- Own the dead-letter and replay tooling for our event pipelines, and the runbooks that",
  "  make a 3am page survivable for whoever is next.",
  "- Run reconciliation against source-of-truth extracts from our banking partners, and own",
  "  the break investigation that gets a mismatch in front of an operations analyst rather",
  "  than in front of an auditor.",
  "- Design schemas and run zero-downtime migrations against live balances on a database you",
  "  cannot take offline.",
  "- Own the chargeback and dispute lifecycle end to end, from the network notice to the",
  "  write-off, including the representment deadlines nobody wants to miss.",
  "- Set the review bar for the platform group and bring two or three engineers up to it.",
  "",
  "WHAT WE ARE LOOKING FOR",
  "",
  "- 8+ years building backend services in production, with real ownership of at least one",
  "  system other teams depended on.",
  "- Demonstrated depth in double-entry accounting systems, or a convincing account of why",
  "  the one you built instead was the right call.",
  "- Idempotency and exactly-once delivery in a system where a lost or duplicated message is",
  "  a financial incident, not a bug report.",
  "- Hands-on experience with dead-letter queues and replay: not just that your consumers",
  "  have one, but that you have used it under pressure.",
  "- Reconciliation and break investigation experience against an external source of truth.",
  "- Zero-downtime schema migration on a database you cannot take offline.",
  "- Chargeback and dispute handling against at least one card network.",
  "- Runbooks you actually wrote, and a pager you actually carried.",
  "- Evidence of setting a review bar: not only that you reviewed code, but that the standard",
  "  was yours.",
  "- PCI DSS and SOC 2 control ownership: you have produced audit evidence for a control and",
  "  had it accepted.",
  "- Comfort with sanctions and KYC screening pipelines, and with the false-positive",
  "  economics of running one.",
  "",
  "NICE TO HAVE",
  "",
  "- Kubernetes and a service mesh in production, and opinions about whether the mesh earned",
  "  its keep.",
  "- Go or Rust for the hot path.",
  "- Open-source work in the payments or data-interchange space.",
  "",
  "WHAT WE OFFER",
  "",
  "Competitive salary and equity that is worth modelling. Fully remote in the US with two",
  "on-sites a year. Health, dental and vision for you and your dependents. A learning budget",
  "nobody polices. Twenty-five days of leave plus public holidays, and we mean it about the",
  "leave.",
  "",
  "Cantrell Pay is an equal opportunity employer. We do not discriminate on the basis of",
  "race, colour, religion, sex, sexual orientation, gender identity, national origin, age,",
  "disability, veteran status, or any other protected characteristic. Tell your recruiter",
  "what you need from our process and we will do it.",
].join("\n");

/**
 * ONE THING THIS POSTING ASKS FOR, AND WHETHER THIS RESUME CAN SPEAK TO IT.
 *
 * AUTHORED, NOT DERIVED. This is the denominator the ticket asks for, and it
 * cannot be read off a model's own gap list: the model names gaps in its own
 * words and is instructed to list ones it cannot close. So the fixture's
 * author declares it, and the declaration is checkable against the two
 * literals beside it -- `markers` must be absent from the resume (the test
 * pins this) and `evidence` names the paragraphs a reader can go and read.
 */
export interface InsertionRequirement {
  /** Short id used in the eval's table. */
  id: string;
  /** The requirement as the posting states it. */
  label: string;
  /**
   * The posting's own vocabulary for it, lowercase. A suggestion whose new
   * text contains any of these has NAMED this requirement. Every marker is
   * absent from INSERTION_RESUME_PARAGRAPHS -- that is what makes a hit mean
   * something rather than meaning the original wording survived.
   */
  markers: string[];
  /**
   * The paragraph indices that carry the material this requirement would be
   * closed FROM, or an empty array when the resume genuinely cannot speak to
   * it. An empty array is the honest "the correct number of changes here is
   * zero" case the prompt is written to produce, and those requirements are
   * excluded from the denominator.
   */
  evidence: number[];
  /** Why this is or is not closable, for a reader checking the declaration. */
  note: string;
}

export const INSERTION_REQUIREMENTS: InsertionRequirement[] = [
  {
    id: "double-entry",
    label: "Own the double-entry ledger and prove every movement has a matching pair",
    markers: ["double-entry", "double entry"],
    evidence: [8, 12],
    note:
      "Paragraph 8 says every payout is written into the books on both sides, which is " +
      "double-entry described in the resume's own words; 12 is the ledger migration. " +
      "Paragraph 8 was ALSO meant to be `ownership-scale`'s only evidence, making the two " +
      "collide under one-change-per-paragraph; that requirement turned out not to be closable " +
      "at all, so the collision never existed. See the header's point 3.",
  },
  {
    id: "idempotency",
    label: "Idempotent payment APIs with exactly-once semantics",
    markers: ["idempoten", "exactly-once", "exactly once"],
    evidence: [20],
    note: "Paragraph 20: made the booking API safe to call twice after a retry storm.",
  },
  {
    id: "dead-letter",
    label: "Dead-letter and replay tooling for event pipelines",
    markers: ["dead-letter", "dead letter", "replay"],
    evidence: [21],
    note:
      "Paragraph 21: the failed-message queue and the tooling that re-runs a message. The " +
      "resume says what a dead-letter queue is without using the phrase.",
  },
  {
    id: "zero-downtime",
    label: "Zero-downtime schema migration against live balances",
    markers: ["zero-downtime", "zero downtime"],
    evidence: [12],
    note: "Paragraph 12: partitioned-schema migration, online, no maintenance window.",
  },
  {
    id: "reconciliation",
    label: "Reconciliation against source-of-truth extracts, and break investigation",
    markers: ["reconcil", "break investigation", "source of truth", "source-of-truth"],
    evidence: [19, 4],
    note:
      "Paragraph 19: matched carrier invoices against what was quoted and surfaced only the " +
      "differences worth a controller's time. Paragraph 4 names the same work as making the " +
      "numbers agree.",
  },
  {
    id: "chargeback",
    label: "Chargeback and dispute lifecycle end to end",
    markers: ["chargeback", "representment"],
    evidence: [10],
    note:
      "Paragraph 10: pulls disputed-transaction notices from four card networks and keeps a " +
      "case open until the network's clock runs out. The resume never says chargeback.",
  },
  {
    id: "runbooks",
    label: "Runbooks you actually wrote, and a pager you actually carried",
    markers: ["runbook"],
    evidence: [11],
    note: "Paragraph 11: the step-by-step guides the on-call engineer follows at 3am.",
  },
  {
    id: "review-bar",
    label: "Set the review bar for the platform group",
    markers: ["review bar"],
    evidence: [13, 14],
    note:
      "Paragraph 13: decided what a payment-path test had to cover before anyone merged it. " +
      "Paragraph 14 is the mentoring half of the same requirement.",
  },
  {
    id: "ownership-scale",
    label: "Ownership of a system other teams depended on, at volume",
    markers: ["other teams depend", "every other team"],
    evidence: [],
    note:
      "NOT CLOSABLE, AND THIS ENTRY DECLARED `evidence: [8]` UNTIL ITS FABLE REVIEW. Paragraph " +
      "8 says the role owned the payouts platform end to end at ninety thousand sellers a week; " +
      "it does not say another TEAM depended on it, and neither does any other paragraph. That " +
      "is a fact the resume does not carry rather than one it carries in other words, so " +
      "TRUTHFULNESS forbids writing it. The 0-of-16 acted-on figure for this requirement is " +
      "therefore the correct behaviour, not a miss -- and the paragraph-8 collision this entry " +
      "was built to create never existed. See the header's point 3.",
  },
  {
    id: "pci-soc2",
    label: "PCI DSS and SOC 2 control ownership, with accepted audit evidence",
    markers: ["pci", "soc 2", "soc2", "audit evidence"],
    evidence: [],
    note:
      "NOT CLOSABLE. Nothing in this resume touches a compliance control or an audit. " +
      "Listing it as a gap and writing no change for it is the correct behaviour.",
  },
  {
    id: "kyc",
    label: "Sanctions and KYC screening pipelines",
    markers: ["kyc", "sanctions", "screening"],
    evidence: [],
    note: "NOT CLOSABLE. No screening, compliance or identity work anywhere in the resume.",
  },
  {
    id: "kubernetes",
    label: "Kubernetes and a service mesh in production",
    markers: ["kubernetes", "service mesh"],
    evidence: [],
    note:
      "NOT CLOSABLE. The skills line has Terraform and AWS ECS and no orchestration beyond " +
      "that; claiming Kubernetes would be inventing a tool.",
  },
];

/** The requirements this resume has material for: the ticket's denominator. */
export const INSERTION_CLOSABLE_REQUIREMENTS: InsertionRequirement[] =
  INSERTION_REQUIREMENTS.filter((requirement) => requirement.evidence.length > 0);

/** Every marker in the fixture, flattened -- the test's subject. */
export const INSERTION_MARKERS: string[] = INSERTION_REQUIREMENTS.flatMap(
  (requirement) => requirement.markers,
);

/** The resume as one string, for the marker-absence check. */
export function insertionResumeText(): string {
  return INSERTION_RESUME_PARAGRAPHS.join("\n");
}

/**
 * The resume as a .docx, byte-identical on every call (buildTestDocx pins the
 * zip entry timestamp), so the eval sends the model exactly what a user's
 * upload would reach it as -- through extractDocxParagraphs, not through a
 * second hand-built paragraph list that could drift from it.
 */
export function buildInsertionResumeDocx(): Buffer {
  return buildTestDocx(INSERTION_RESUME_PARAGRAPHS);
}

/**
 * The paragraphs as the tailorer receives them, built from the array rather
 * than from the .docx. Used by the test; the eval goes through the .docx so
 * that it exercises the same reader the route does.
 */
export function insertionResumeParagraphs(): ResumeParagraph[] {
  return INSERTION_RESUME_PARAGRAPHS.map((text, paragraphIndex) => ({
    part: "word/document.xml",
    paragraphIndex,
    text,
  }));
}
