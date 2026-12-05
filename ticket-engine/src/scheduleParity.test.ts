import { describe, expect, it } from "vitest";
import { isPromotionScheduled } from "./promotionSchedule";

/**
 * Shared schedule fixture — the TS half of the TS↔Go parity contract.
 *
 * The same case table lives in omni/src/modals/scheduleParity_test.go and is
 * run against Go's `services.PromotionScheduled` AND the real
 * `GetByLocationGroupAndSchedule` SQL. If the two engines ever read a
 * schedule row differently, one of the two files fails. Change both together.
 *
 * Case marked `go: false` has no Postgres representation (all_week is NOT
 * NULL, so "no schedule columns at all" only exists for hand-built objects);
 * those run here only.
 */
interface ScheduleCase {
  name: string;
  allWeek: boolean | null | undefined;
  mon: boolean | null | undefined;
  tue: boolean | null | undefined;
  /** [year, monthIndex, day]: 2026-06-08 is a Monday, 2026-06-09 a Tuesday. */
  date: [number, number, number];
  want: boolean;
  go: boolean;
}

const cases: ScheduleCase[] = [
  {
    name: "partial row (no all_week, no days) schedules every day",
    allWeek: undefined,
    mon: undefined,
    tue: undefined,
    date: [2026, 5, 8],
    want: true,
    go: false, // all_week is NOT NULL in Postgres
  },
  {
    name: "all_week = true wins over a false Monday flag",
    allWeek: true,
    mon: false,
    tue: false,
    date: [2026, 5, 8],
    want: true,
    go: true,
  },
  {
    name: "all_week = false + mon = true schedules Monday",
    allWeek: false,
    mon: true,
    tue: false,
    date: [2026, 5, 8],
    want: true,
    go: true,
  },
  {
    name: "all_week = false + mon = true does not schedule Tuesday",
    allWeek: false,
    mon: true,
    tue: false,
    date: [2026, 5, 9],
    want: false,
    go: true,
  },
  {
    name: "all_week = false with no day selected schedules nothing",
    allWeek: false,
    mon: false,
    tue: false,
    date: [2026, 5, 8],
    want: false,
    go: true,
  },
];

describe("schedule parity fixture (mirrored in omni scheduleParity_test.go)", () => {
  for (const c of cases) {
    it(`${c.name}${c.go ? "" : " [TS-only]"}`, () => {
      // Build the row with ONLY the columns the case names: forcing an
      // explicit false on the other days would turn a partial row into a
      // day-scheduled one.
      const promotion: Record<string, unknown> = { all_week: c.allWeek };
      if (c.mon !== undefined) promotion.mon = c.mon;
      if (c.tue !== undefined) promotion.tue = c.tue;
      const [y, m, d] = c.date; // month is 0-based: 5 = June
      expect(
        isPromotionScheduled(promotion as never, new Date(y, m, d, 12)),
      ).toBe(c.want);
    });
  }
});
