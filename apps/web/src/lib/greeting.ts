/**
 * Picks a time-of-day greeting from a Date's LOCAL hour -- i.e. whatever
 * timezone the Date was constructed in. Callers on the dashboard pass
 * `new Date()`, so this reads the browser's own clock, not anything the
 * server reports; there's no "server time" concept involved at all.
 *
 * Boundaries (inclusive of the lower bound, exclusive of the upper):
 *   [0, 12)  -> morning
 *   [12, 18) -> afternoon
 *   [18, 24) -> evening
 *
 * A plain function of a Date, not a hook or a component, specifically so a
 * test can hand it a fixed instant (`new Date(2026, 0, 1, 11, 59)`) instead
 * of depending on whatever time the suite happens to run at.
 */
export function getTimeOfDayGreeting(date: Date): string {
  const hour = date.getHours();

  if (hour < 12) {
    return "Good morning";
  }

  if (hour < 18) {
    return "Good afternoon";
  }

  return "Good evening";
}
