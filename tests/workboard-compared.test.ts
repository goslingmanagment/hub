import { describe, expect, it } from "vitest";

import { withPrevious } from "../apps/workboard/src/shared/rows/compared.ts";

describe("a period of the rows beside Hub's comparison", () => {
  it("takes the period before alone, each their own, and keeps its own money", () => {
    const own = [{ id: 1, net: 700, previous: null }, { id: 2, net: 300, previous: null }] as { id: number; net: number; previous: number | null }[];
    const asked = [{ id: 2, net: 250, previous: 90 }, { id: 1, net: 700, previous: null }, { id: 3, net: 0, previous: 40 }];
    expect(withPrevious(own, asked, (one) => one.id)).toEqual([
      { id: 1, net: 700, previous: null }, { id: 2, net: 300, previous: 90 }, { id: 3, net: 0, previous: 40 },
    ]);
  });
});
