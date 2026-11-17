import { describe, expect, it } from "vitest";
import { GRINDER_CLEANING_LABEL, GRINDER_CLEANING_START, isGrinderCleaningDay } from "../shared/grinder-cleaning";

describe("Grinder cleaning calendar", () => {
  it("starts on the requested date and repeats every four UTC calendar days across months and years", () => {
    expect(GRINDER_CLEANING_START).toBe("2026-11-17");
    expect(GRINDER_CLEANING_LABEL).toBe("Чистка кофемолок");
    for (const date of ["2026-11-17", "2026-11-21", "2026-11-25", "2026-11-29", "2026-12-03", "2026-12-31", "2027-01-04"])
      expect(isGrinderCleaningDay(date), date).toBe(true);
    for (const date of ["2026-11-13", "2026-11-16", "2026-11-18", "2026-11-20", "2026-12-01", "2027-01-01"])
      expect(isGrinderCleaningDay(date), date).toBe(false);
  });

  it("rejects invalid dates and timestamps rather than silently normalizing them", () => {
    for (const date of ["", "2026-11-31", "2027-02-29", "2026-13-01", "2026-1-17", "2026-11-17T00:00:00Z", "garbage"])
      expect(isGrinderCleaningDay(date), date).toBe(false);
  });
});
