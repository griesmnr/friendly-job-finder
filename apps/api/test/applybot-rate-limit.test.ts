import { describe, expect, it } from "vitest";
import { DomainRateLimiter, hostnameOf } from "../src/applybot/ats/rate-limit.js";

// --------------------------------------------------------------------------
// Design §7.3 / ticket 4d41276 (child #9): per-destination-domain rate
// limiting. Acceptance criterion: "a burst to one host is spread, a burst
// across hosts is not. Both pinned."
//
// Every test below uses an injected clock and a small `minIntervalMs` so
// the suite proves the ARITHMETIC without waiting out real time.
// --------------------------------------------------------------------------

describe("DomainRateLimiter: a burst to one host is spread", () => {
  it("queues successive reservations for the SAME host minIntervalMs apart, pinned by value", () => {
    const limiter = new DomainRateLimiter({ minIntervalMs: 1000, now: () => 5000 });
    // Three reservations "at the same instant" -- exactly what a burst off
    // the job queue looks like: several jobs claimed back to back, each
    // reserving before any of them has actually waited.
    expect(limiter.reserveDelayMs("jobs.lever.co")).toBe(0);
    expect(limiter.reserveDelayMs("jobs.lever.co")).toBe(1000);
    expect(limiter.reserveDelayMs("jobs.lever.co")).toBe(2000);
    expect(limiter.reserveDelayMs("jobs.lever.co")).toBe(3000);
  });

  it("a later reservation made after the interval has actually elapsed owes nothing extra, and its slot advances to NOW rather than staying stale", () => {
    let now = 0;
    const limiter = new DomainRateLimiter({ minIntervalMs: 1000, now: () => now });
    expect(limiter.reserveDelayMs("jobs.lever.co")).toBe(0);
    now = 5000; // well past the 1000ms interval
    expect(limiter.reserveDelayMs("jobs.lever.co")).toBe(0);
    // THE PART A RETURNED-0 CHECK ALONE CANNOT PIN: if the host's internal
    // slot were left at the stale 1000 (the first reservation's
    // priorSlot + interval) instead of being advanced to the real `now`
    // of 5000, THIS call would still read 0 -- `Math.max(0, 1000 - 5000)`
    // clamps to 0 exactly like the correct `Math.max(0, 5000 - 5000)`
    // does. A third reservation at the SAME instant is what tells them
    // apart: correct code owes the full interval from 5000 (-> 1000);
    // stale internal state owes it from the long-expired 1000 (-> 0).
    expect(limiter.reserveDelayMs("jobs.lever.co")).toBe(1000);
  });

  it("a reservation made just inside the interval owes exactly the remainder, not the full interval again", () => {
    let now = 0;
    const limiter = new DomainRateLimiter({ minIntervalMs: 1000, now: () => now });
    expect(limiter.reserveDelayMs("jobs.lever.co")).toBe(0);
    now = 400; // 600ms still owed
    expect(limiter.reserveDelayMs("jobs.lever.co")).toBe(600);
  });

  it("hostnames are case-insensitive -- the same host spelled differently still queues", () => {
    const limiter = new DomainRateLimiter({ minIntervalMs: 1000, now: () => 0 });
    expect(limiter.reserveDelayMs("Jobs.Lever.co")).toBe(0);
    expect(limiter.reserveDelayMs("jobs.lever.co")).toBe(1000);
  });
});

describe("DomainRateLimiter: a burst across hosts is NOT spread", () => {
  it("three different hosts reserved back to back each get 0 -- they do not share one clock", () => {
    const limiter = new DomainRateLimiter({ minIntervalMs: 1000, now: () => 0 });
    expect(limiter.reserveDelayMs("job-boards.greenhouse.io")).toBe(0);
    expect(limiter.reserveDelayMs("jobs.lever.co")).toBe(0);
    expect(limiter.reserveDelayMs("jobs.ashbyhq.com")).toBe(0);
  });

  it("spacing accumulated against one host does not bleed into another host's schedule", () => {
    const limiter = new DomainRateLimiter({ minIntervalMs: 1000, now: () => 0 });
    // Build up a backlog against host A.
    expect(limiter.reserveDelayMs("a.example")).toBe(0);
    expect(limiter.reserveDelayMs("a.example")).toBe(1000);
    expect(limiter.reserveDelayMs("a.example")).toBe(2000);
    // Host B's first reservation, at the SAME instant, is unaffected.
    expect(limiter.reserveDelayMs("b.example")).toBe(0);
  });
});

describe("DomainRateLimiter: the default interval, and construction", () => {
  it("defaults to a positive interval without an options object at all", () => {
    const limiter = new DomainRateLimiter();
    const first = limiter.reserveDelayMs("example.test");
    const second = limiter.reserveDelayMs("example.test");
    expect(first).toBe(0);
    // Can't pin the exact default to a literal without coupling this test
    // to the constant, but the contract -- second reservation for the same
    // host at the same instant owes something -- must hold under the
    // real clock too.
    expect(second).toBeGreaterThan(0);
  });
});

describe("hostnameOf", () => {
  // The lower-casing is `URL`'s OWN normalization, not something hostnameOf
  // does -- mutating away an explicit `.toLowerCase()` call this function
  // used to have changed nothing a test could observe, which is what
  // proved the call dead rather than load-bearing. Kept as a regression
  // test on the WHATWG behavior this function relies on, not as a test of
  // this function's own logic.
  it("reads a lower-cased hostname, same as `new URL(...).hostname` itself does", () => {
    expect(hostnameOf("https://Jobs.Lever.co/exampleco/abc")).toBe("jobs.lever.co");
  });

  it("returns null for a URL that does not parse", () => {
    expect(hostnameOf("careers.exampleco.com/apply")).toBeNull();
  });

  it("a scheme with no hostname (e.g. `about:blank`) parses to an empty string, not null -- it IS a valid URL, it just names no host", () => {
    expect(hostnameOf("about:blank")).toBe("");
  });
});
