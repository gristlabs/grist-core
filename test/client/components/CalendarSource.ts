import { adjust, CalendarDate, EventContext, EventRange, MakeTZDate } from "app/client/components/CalendarSource";

import { assert } from "chai";

import type { TZDate } from "@toast-ui/calendar";

function makeStubTzDate(d: CalendarDate): TZDate {
  const base = new Date(d.valueOf());
  return Object.assign(base, {
    timezone: undefined as string | undefined,
    tz(tzName: string) {
      const shifted = makeStubTzDate(base);
      (shifted as any).timezone = tzName;
      return shifted;
    },
    addHours(hours: number) {
      return makeStubTzDate(new Date(base.valueOf() + hours * 3600 * 1000));
    },
    toDate() {
      return new Date(base.valueOf());
    },
  }) as unknown as TZDate;
}

describe("CalendarSource", function() {
  const makeTzDate: MakeTZDate = d => makeStubTzDate(d);

  describe("adjust", function() {
    it("skips TZDate.tz conversion when docTz matches the runtime local timezone for a plain Date", function() {
      const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      let tzCalled = false;
      const trackingTzDate: MakeTZDate = (d) => {
        tzCalled = true;
        return makeStubTzDate(d);
      };

      const rawDate = new Date("2024-03-31T08:30:00Z");
      const adjusted = adjust(rawDate, "DateTime", localTz, trackingTzDate);

      assert.strictEqual(adjusted, rawDate);
      assert.isFalse(tzCalled);
    });

    it("converts DateTime via TZDate.tz when docTz differs from the runtime local timezone", function() {
      const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const otherTz = localTz === "Pacific/Honolulu" ? "Asia/Tokyo" : "Pacific/Honolulu";
      const rawDate = new Date("2024-07-15T12:00:00Z");

      const adjusted = adjust(rawDate, "DateTime", otherTz, makeTzDate);

      assert.notStrictEqual(adjusted, rawDate);
      assert.equal((adjusted as { timezone?: string }).timezone, otherTz);
    });

    it("shifts Date-only columns by local timezone offset so UTC midnight lands on the calendar date", function() {
      const rawDate = new Date("2024-06-15T00:00:00Z");
      const ctx: EventContext = {
        startType: "Date",
        endType: "Date",
        docTz: "America/New_York",
        choiceOptions: {},
      };
      const range = new EventRange({ startDate: rawDate, endDate: null, isAllDay: false }, ctx, makeTzDate);

      assert.isTrue(range.isAllDay);
      assert.equal(range.start.getFullYear(), 2024);
      assert.equal(range.start.getMonth(), 5);
      assert.equal(range.start.getDate(), 15);
    });
  });
});
