import { describe, expect, it } from "vitest";
import { getTimeOfDayGreeting } from "./greeting.ts";

function atHour(hour: number, minute = 0): Date {
  return new Date(2026, 0, 1, hour, minute);
}

describe("getTimeOfDayGreeting", () => {
  it("returns a morning greeting for 09:00", () => {
    expect(getTimeOfDayGreeting(atHour(9))).toBe("Good morning");
  });

  it("returns an afternoon greeting for 14:00", () => {
    expect(getTimeOfDayGreeting(atHour(14))).toBe("Good afternoon");
  });

  it("returns an evening greeting for 20:00", () => {
    expect(getTimeOfDayGreeting(atHour(20))).toBe("Good evening");
  });

  it("treats 11:59 as still morning", () => {
    expect(getTimeOfDayGreeting(atHour(11, 59))).toBe("Good morning");
  });

  it("treats the 12:00 boundary as afternoon", () => {
    expect(getTimeOfDayGreeting(atHour(12, 0))).toBe("Good afternoon");
  });

  it("treats 17:59 as still afternoon", () => {
    expect(getTimeOfDayGreeting(atHour(17, 59))).toBe("Good afternoon");
  });

  it("treats the 18:00 boundary as evening", () => {
    expect(getTimeOfDayGreeting(atHour(18, 0))).toBe("Good evening");
  });

  it("treats midnight as evening-side (still within the [18,24) + [0,12) wraparound's morning half)", () => {
    // 00:00 is hour 0, which falls in the morning window ([0, 12)) -- not a
    // boundary this ticket calls out, but worth pinning so a future refactor
    // of the comparisons can't silently flip the wraparound.
    expect(getTimeOfDayGreeting(atHour(0, 0))).toBe("Good morning");
  });

  it("treats 23:59 as evening", () => {
    expect(getTimeOfDayGreeting(atHour(23, 59))).toBe("Good evening");
  });
});
