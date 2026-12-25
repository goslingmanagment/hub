import { expect, it } from "vitest";
import { changeOrder, journalOrder } from "../apps/workboard/src/shared/sales/journalOrder.ts";

it("restores both directions of the sales order after leaving the journal for a shift", () => {
  const start = journalOrder(new URLSearchParams(), false);
  const descending = changeOrder(start, "sales");
  expect(descending).toEqual({ sort: "sales", dir: "desc" });
  const back = journalOrder(new URLSearchParams(descending), false);
  expect(back).toEqual({ sort: "sales", ascending: false });
  const reversed = new URLSearchParams(changeOrder(back, "sales"));
  expect(journalOrder(reversed, false)).toEqual({ sort: "sales", ascending: true });
});

it("keeps old bookmarks usable and never selects a hidden column on the personal home", () => {
  const team = journalOrder(new URLSearchParams("sort=perHour&dir=desc"), false);
  expect(team.sort).toBe("hour");
  const names = new URLSearchParams(changeOrder(team, "person"));
  expect(names.toString()).toBe("sort=who&dir=asc");
  expect(journalOrder(names, false)).toEqual({ sort: "person", ascending: true });
  for (const q of [names, new URLSearchParams("sort=other&dir=asc")]) {
    expect(journalOrder(q, true)).toEqual({ sort: "date", ascending: false });
  }
});
