import { describe, expect, it } from "vitest";

import { nightSlotPreview, nightSwapWords, slotNextDays, slotWords, weekdaysWords } from "../packages/ui/src/people/words.ts";

// A slot's days are the calendar days it STARTS on (schedule-slots.ts): a night slot (begun before 06:00) on «сб» is the
// night from Friday into Saturday, and its words say so; every other slot reads as before.

// The nights are glued by no-break spaces (they wrap whole); compared here as plain spaces.
const plain = (words: { hours: string; days: string }) => ({ hours: words.hours, days: words.days.replaceAll("\u00a0", " ") });
const night = (weekdays: string[] | null) => plain(slotWords({ start: "00:00", end: "08:00", weekdays }));

describe("slotWords", () => {
  it("names the nights of a night slot", () => {
    expect(night(["tue", "wed", "thu", "fri", "sat"])).toEqual({ hours: "00:00–08:00", days: "вт–сб · ночи пн→вт … пт→сб" });
    expect(night(["sat"]).days).toBe("сб · ночь пт→сб");
    expect(night(["tue", "thu"]).days).toBe("вт, чт · ночи пн→вт, ср→чт");
    expect(night(["mon", "tue"]).days).toBe("пн, вт · ночи вс→пн, пн→вт");
    expect(slotWords({ start: "00:00", end: "08:00", weekdays: ["tue", "wed", "thu", "fri", "sat"] }).days).toBe("вт–сб · ночи\u00a0пн→вт\u00a0…\u00a0пт→сб");
  });

  it("runs a night slot's days on across Sunday", () => {
    expect(night(["sun", "mon"]).days).toBe("вс, пн · ночи сб→вс, вс→пн");
    expect(night(["mon", "sat", "sun"]).days).toBe("сб–пн · ночи пт→сб … вс→пн");
    expect(night(["mon", "wed", "sun"]).days).toBe("вс, пн, ср · ночи сб→вс, вс→пн, вт→ср");
  });

  it("leaves every day and days not set as they were", () => {
    expect(night(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]).days).toBe("каждый день");
    expect(night(null).days).toBe("");
    expect(night([]).days).toBe("");
  });

  it("counts any start before 06:00 as a night, 06:00 and later not", () => {
    expect(plain(slotWords({ start: "05:59", end: "13:00", weekdays: ["sat"] })).days).toBe("сб · ночь пт→сб");
    expect(slotWords({ start: "06:00", end: "14:00", weekdays: ["sat"] }).days).toBe("сб");
  });

  it("keeps day and evening slots word for word", () => {
    for (const [start, end] of [["08:00", "16:00"], ["18:00", "02:00"]] as const) {
      for (const weekdays of [["tue", "wed", "thu", "fri", "sat"], ["sat"], ["tue", "thu"], ["sun", "mon"], null]) {
        expect(slotWords({ start, end, weekdays })).toEqual({ hours: `${start}–${end}`, days: weekdaysWords(weekdays) });
      }
    }
    expect(slotWords({ start: "18:00", end: "02:00", weekdays: ["sun", "mon"] }).days).toBe("пн, вс");
    expect(slotWords({ start: "08:00", end: "16:00", weekdays: ["mon", "tue", "wed", "fri"] }).days).toBe("пн–ср, пт");
  });
});

describe("slotNextDays", () => {
  it("starts from the later of the slot's first day and today", () => {
    // 2026-12-05 is a Saturday.
    expect(slotNextDays(["tue", "wed", "thu"], null, "2026-12-05", 3)).toEqual(["2026-12-08", "2026-12-09", "2026-12-10"]);
    expect(slotNextDays(["tue", "wed", "thu"], "2026-12-10", "2026-12-05", 3)).toEqual(["2026-12-10", "2026-12-15", "2026-12-16"]);
    expect(slotNextDays(["tue"], "2026-11-01", "2026-12-05", 1)).toEqual(["2026-12-08"]);
    expect(slotNextDays(["tue"], "не день", "2026-12-05", 1)).toEqual(["2026-12-08"]);
  });

  it("runs every day when no days are set, across a month and a year", () => {
    expect(slotNextDays(null, "2026-12-30", "2026-12-05", 4)).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
    expect(slotNextDays([], null, "2026-11-30", 2)).toEqual(["2026-11-30", "2026-12-01"]);
  });
});

describe("nightSlotPreview", () => {
  it("shows a night slot's next nights by date", () => {
    expect(nightSlotPreview({ start: "00:00", end: "08:00", weekdays: ["tue", "wed", "thu", "fri", "sat"] }, "2026-12-07", "2026-12-05"))
      .toBe("Ближайшие смены: ночь пн→вт (8 дек. 00:00–08:00), вт→ср (9 дек.), ср→чт (10 дек.)");
    expect(nightSlotPreview({ start: "02:00", end: "10:00", weekdays: ["fri"] }, null, "2026-12-30", 2))
      .toBe("Ближайшие смены: ночь чт→пт (1 янв. 02:00–10:00), чт→пт (8 янв.)");
    expect(nightSlotPreview({ start: "00:00", end: "08:00", weekdays: null }, null, "2026-12-05", 1))
      .toBe("Ближайшая смена: ночь пт→сб (5 дек. 00:00–08:00)");
  });

  it("says nothing of a slot begun at 06:00 or later", () => {
    expect(nightSlotPreview({ start: "18:00", end: "02:00", weekdays: ["fri"] }, null, "2026-12-05")).toBeNull();
    expect(nightSlotPreview({ start: "06:00", end: "14:00", weekdays: null }, null, "2026-12-05")).toBeNull();
  });
});

describe("nightSwapWords", () => {
  it("says the night of a swap begun before 06:00", () => {
    expect(nightSwapWords("2026-12-06", "00:00", "08:00")).toBe("Это ночь сб→вс, 6 дек. 00:00–08:00 МСК");
    expect(nightSwapWords("2027-01-01", "03:00", "11:00")).toBe("Это ночь чт→пт, 1 янв. 03:00–11:00 МСК");
    expect(nightSwapWords("2026-12-01", "05:30", "12:00")).toBe("Это ночь пн→вт, 1 дек. 05:30–12:00 МСК");
  });

  it("says nothing of a day or evening swap, or without a day", () => {
    expect(nightSwapWords("2026-12-06", "18:00", "02:00")).toBeNull();
    expect(nightSwapWords("2026-12-06", "06:00", "14:00")).toBeNull();
    expect(nightSwapWords("", "00:00", "08:00")).toBeNull();
  });
});
