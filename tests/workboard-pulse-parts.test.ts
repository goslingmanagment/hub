import { expect, it } from "vitest";

import { fanPulseListQuerySchema, type FanPulseList } from "@agency_hub_core/contracts";

import { figuresOf, joined } from "../apps/workboard/src/screens/fans/pulse/figures.ts";

// A queue of «Пульс» by parts, as a screen that asks Hub for them has it.

it("takes the longest cursor Hub gives", () => {
  expect(fanPulseListQuerySchema.safeParse({ queue: "shift", limit: 50, cursor: "c".repeat(300) }).success).toBe(true);
  expect(fanPulseListQuerySchema.safeParse({ queue: "shift", limit: 50, cursor: "c".repeat(513) }).success).toBe(false);
});

it("is one list on the screen, a fan who moved between two parts shown once, its figures Hub's own", () => {
  const part = (members: number[]) => ({
    asOf: "2026-12-23T00:00:00.000Z", fans: 60, chats: 50, visibleChats: 40, counts: { shift: 55 }, rows: members.map((member) => ({ member })),
  }) as unknown as FanPulseList;
  const list = joined([part([1, 2, 3]), part([3, 4])]);
  expect(list.rows.map((row) => row.member)).toEqual([1, 2, 3, 4]);
  expect(figuresOf(list)).toMatchObject({ fans: 60, counts: { shift: 55 } });
});
