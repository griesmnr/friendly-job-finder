import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, pool } from "../src/db/client.js";
import {
  addStatusEvent,
  createApplication,
  createUser,
  getApplicationStatusHistory,
} from "../src/db/queries.js";

// These tests run against a real Postgres (see apps/api's migrate:up/down
// scripts and the repo's docker-compose postgres service) -- there is no
// mock/in-memory substitute here, deliberately: the thing worth testing is
// that the schema and these queries agree with each other, which a mock
// can't tell you.
//
// RESTART IDENTITY CASCADE also resets status_events' bigserial id, which
// the ordering test below relies on starting from a known point.
beforeEach(async () => {
  await pool.query("TRUNCATE users, applications, status_events RESTART IDENTITY CASCADE");
});

afterAll(async () => {
  await closePool();
});

describe("users", () => {
  it("creates a user with a generated id and created_at", async () => {
    const user = await createUser("nicole@example.com");

    expect(user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(user.email).toBe("nicole@example.com");
    expect(user.createdAt).toBeInstanceOf(Date);
  });

  it("rejects a duplicate email (unique constraint)", async () => {
    await createUser("dupe@example.com");
    await expect(createUser("dupe@example.com")).rejects.toThrow();
  });
});

describe("applications", () => {
  it("creates an application for a given user", async () => {
    const user = await createUser("applicant@example.com");

    const application = await createApplication({
      userId: user.id,
      company: "Acme Corp",
      role: "Staff Engineer",
      notes: "Referred by a friend",
    });

    expect(application.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(application.userId).toBe(user.id);
    expect(application.company).toBe("Acme Corp");
    expect(application.role).toBe("Staff Engineer");
    expect(application.notes).toBe("Referred by a friend");
    expect(application.createdAt).toBeInstanceOf(Date);
  });

  it("allows notes to be omitted", async () => {
    const user = await createUser("no-notes@example.com");

    const application = await createApplication({
      userId: user.id,
      company: "Beta Inc",
      role: "PM",
    });

    expect(application.notes).toBeNull();
  });
});

describe("status events", () => {
  it("adds a status event for an application", async () => {
    const user = await createUser("events@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Gamma LLC",
      role: "Designer",
    });

    const event = await addStatusEvent({
      applicationId: application.id,
      status: "applied",
      source: "manual",
      rawNote: "Submitted via careers page",
    });

    expect(event.applicationId).toBe(application.id);
    expect(event.status).toBe("applied");
    expect(event.source).toBe("manual");
    expect(event.rawNote).toBe("Submitted via careers page");
    expect(event.detectedAt).toBeInstanceOf(Date);
  });

  it("rejects a status outside packages/shared's ApplicationStatus values", async () => {
    const user = await createUser("bad-status@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Delta Co",
      role: "Analyst",
    });

    await expect(
      addStatusEvent({
        applicationId: application.id,
        // @ts-expect-error -- deliberately outside ApplicationStatus to prove the DB CHECK constraint (not just TS) enforces it
        status: "withdrawn",
        source: "manual",
      }),
    ).rejects.toThrow();
  });

  it("returns an application's status history ordered by detected_at, oldest first", async () => {
    const user = await createUser("history@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Epsilon GmbH",
      role: "SRE",
    });

    const base = new Date("2026-01-01T00:00:00Z");
    // Inserted deliberately out of chronological order: offer first, then
    // applied, then interviewing -- so a passing test proves the query
    // orders by detected_at rather than by insertion order.
    await addStatusEvent({
      applicationId: application.id,
      status: "offer",
      source: "manual",
      detectedAt: new Date(base.getTime() + 2 * 86_400_000),
    });
    await addStatusEvent({
      applicationId: application.id,
      status: "applied",
      source: "manual",
      detectedAt: base,
    });
    await addStatusEvent({
      applicationId: application.id,
      status: "interviewing",
      source: "email",
      detectedAt: new Date(base.getTime() + 1 * 86_400_000),
    });

    const history = await getApplicationStatusHistory(application.id);

    expect(history.map((event) => event.status)).toEqual(["applied", "interviewing", "offer"]);
    // Each entry really is at/after the previous one.
    for (let i = 1; i < history.length; i++) {
      expect(history[i].detectedAt.getTime()).toBeGreaterThanOrEqual(
        history[i - 1].detectedAt.getTime(),
      );
    }
  });

  it("breaks ties on equal detected_at by insertion order (id ascending)", async () => {
    const user = await createUser("tiebreak@example.com");
    const application = await createApplication({
      userId: user.id,
      company: "Zeta SA",
      role: "QA",
    });

    const sameInstant = new Date("2026-02-01T00:00:00Z");
    const first = await addStatusEvent({
      applicationId: application.id,
      status: "applied",
      source: "manual",
      detectedAt: sameInstant,
    });
    const second = await addStatusEvent({
      applicationId: application.id,
      status: "interviewing",
      source: "manual",
      detectedAt: sameInstant,
    });

    const history = await getApplicationStatusHistory(application.id);

    expect(history.map((event) => event.id)).toEqual([first.id, second.id]);
  });

  it("only returns events for the requested application", async () => {
    const user = await createUser("isolation@example.com");
    const applicationA = await createApplication({
      userId: user.id,
      company: "Eta Ltd",
      role: "Backend",
    });
    const applicationB = await createApplication({
      userId: user.id,
      company: "Theta Ltd",
      role: "Frontend",
    });

    await addStatusEvent({ applicationId: applicationA.id, status: "applied", source: "manual" });
    await addStatusEvent({ applicationId: applicationB.id, status: "rejected", source: "email" });

    const historyA = await getApplicationStatusHistory(applicationA.id);

    expect(historyA).toHaveLength(1);
    expect(historyA[0].status).toBe("applied");
  });
});
