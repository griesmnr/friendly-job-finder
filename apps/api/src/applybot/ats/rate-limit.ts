/**
 * Per-destination-domain rate limiting (design §7.3, ticket 4d41276 /
 * child #9 of epic 7dfa30b). `e8ee08b`'s own words for it: "cheap, honest,
 * and reduces the problem without pretending."
 *
 * WHAT THIS IS NOT. It is not detection evasion -- `e8ee08b` is explicit
 * that disguising automation is the wrong direction, and per-user egress
 * addresses (the option closest to that line) are OUT of this ticket's
 * scope by her decision. This is the opposite move: ApplyBot's own runs,
 * unthrottled, could look like a burst against one employer's job board
 * -- several applications claimed off the queue back-to-back all hitting
 * the same host -- and spacing them out is just not generating that shape
 * in the first place. It does nothing to and says nothing about any
 * single request; it only changes how closely spaced OUR OWN requests to
 * the same host are.
 *
 * WHY HOSTNAME, NOT "employer". Greenhouse, Lever and Ashby each host many
 * employers under one apply-form hostname (job-boards.greenhouse.io,
 * jobs.lever.co, jobs.ashbyhq.com -- design §2.1), so a per-host limiter
 * also caps ApplyBot's aggregate rate against one VENDOR, across every
 * employer and every user. That is not a looser version of "per employer"
 * -- it is arguably the more relevant unit, because §2.2 found the bot
 * check shipped at the ATS PLATFORM, not at an individual employer's
 * careers page. Rate limiting at the hostname is rate limiting at exactly
 * the layer the detection lives in.
 *
 * WHY THIS IS HONEST ABOUT ITS OWN LIMITS, not just its purpose: it is
 * keyed on the job's STORED url's hostname, not the one actually reached
 * after `plan` resolves and possibly navigates to the real apply form
 * (design §2.2's point 5 -- resolution can cross hosts). A posting whose
 * apply form turns out to live on a different host than the one stored on
 * the application is not spaced against that different host by this
 * layer. Closing that gap would mean rate-limiting from inside `plan`,
 * after navigation -- which defeats the point, since the first navigation
 * is itself part of the burst this exists to spread. This limiter spaces
 * out what ApplyBot can know in advance; it does not pretend to more.
 *
 * SCOPE: one worker process, in memory. Nothing here is persisted or
 * shared across worker instances. That matches this app's own deployment
 * shape (`worker.ts`'s header: "a one-worker deployment, which is what
 * friends-scale on Railway is") -- a second worker process would need its
 * own instance of this, which does not exist today and is not required by
 * this ticket.
 */

/**
 * Exported (not just module-private) so a test can pin the production
 * DEFAULT itself rather than hardcoding 20_000 as a magic number it would
 * have to keep in sync by hand.
 */
export const DEFAULT_MIN_INTERVAL_MS = 20_000;

export interface DomainRateLimiterOptions {
  /**
   * Minimum time between two ApplyBot actions against the SAME host.
   * Default 20s: comfortably longer than a human's own click-to-click
   * pace, and short enough that a handful of queued applications to one
   * host clear in minutes, not hours. Nicole's knob to turn, not a
   * measured constant -- nothing in the design doc pins a number.
   */
  minIntervalMs?: number;
  /** Injectable clock. Tests do not wait out the real default. */
  now?: () => number;
}

/**
 * Reads a hostname off a URL, `null` for anything that does not parse.
 * `URL.hostname` is already lower-cased by the WHATWG URL standard itself
 * (verified: `new URL("https://Jobs.Lever.co/x").hostname ===
 * "jobs.lever.co"`), so there is no `.toLowerCase()` to call here -- an
 * earlier version of this function called one anyway, and mutation-testing
 * it proved the call dead: removing it changed nothing a test could see.
 * `reserveDelayMs` below still lower-cases its OWN `host` argument, because
 * that one is not guaranteed to have come from a `URL` at all.
 *
 * Kept as its own tiny function rather than imported from `policy.ts`,
 * because this module has no other reason to depend on the policy table,
 * and the parsing is three lines either way.
 */
export function hostnameOf(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return null;
  }
}

/**
 * Spaces out ApplyBot's own actions against each host. One instance is
 * meant to live for the life of a worker process and be asked about every
 * job it runs.
 *
 * `reserveDelayMs` is call-and-forget: it does not sleep, and it does not
 * wait to see whether the caller actually waits the delay it returns. It
 * ADVANCES the host's next-free slot the instant it is called, not after
 * the wait elapses -- which is what makes two reservations made back to
 * back (the shape of an actual burst) queue correctly even though neither
 * call has slept yet. A caller that reserves a slot and does not wait for
 * it defeats the whole point; `reserveDelayMs`'s only contract is the
 * number it returns, not when the caller acts on it.
 */
export interface RateLimiter {
  reserveDelayMs(host: string): number;
}

export class DomainRateLimiter implements RateLimiter {
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  /** Host -> the earliest time (by `now()`) that host's next action may run. */
  private readonly nextFreeAt = new Map<string, number>();

  constructor(options: DomainRateLimiterOptions = {}) {
    this.minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    this.now = options.now ?? Date.now;
  }

  /**
   * Reserves the next available slot for `host` and returns how many ms
   * the caller must wait before acting. 0 means "go now" -- the common
   * case for a host's first (or only recent) request, and for any host
   * whose last reservation is already further in the past than
   * `minIntervalMs`.
   *
   * Lower-cases `host` itself (DNS names are case-insensitive) rather
   * than trusting every caller to have done that already -- `hostnameOf`
   * above already does, but a caller that hands this a raw `URL.hostname`
   * or a hand-written host string must not silently get two buckets for
   * one host.
   */
  reserveDelayMs(host: string): number {
    const key = host.toLowerCase();
    const now = this.now();
    const priorSlot = this.nextFreeAt.get(key);
    const slot = priorSlot === undefined ? now : Math.max(now, priorSlot + this.minIntervalMs);
    this.nextFreeAt.set(key, slot);
    return Math.max(0, slot - now);
  }
}
