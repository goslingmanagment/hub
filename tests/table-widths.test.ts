import { describe, expect, it } from "vitest";

import { widthsFor, type TableWidths } from "../packages/ui/src/components/tableWidths.ts";

// A table's skeleton stands in the widths its rows had last time (packages/ui Table.tsx): only in the same place, only
// for the same columns, and with the room of a column the skeleton leaves out given to its neighbour.

const KEPT: TableWidths = { place: 1122, sheet: 748, cols: [["name", 200], ["sent", 82], ["bought", 264], ["open", 44]] };

describe("widthsFor", () => {
  it("gives the same columns their widths and the sheet its own", () => {
    expect(widthsFor(KEPT, ["name", "sent", "bought", "open"], 1122)).toEqual({ width: 748, cols: [200, 82, 264, 44] });
    expect(widthsFor({ ...KEPT, sheet: null }, ["name", "sent", "bought", "open"], 1121)?.width).toBeNull();
  });

  it("gives the room of a column left out to the one before it, so every left edge stays", () => {
    expect(widthsFor(KEPT, ["name", "sent", "bought"], 1122)?.cols).toEqual([200, 82, 308]);
    expect(widthsFor(KEPT, ["name", "bought", "open"], 1122)?.cols).toEqual([282, 264, 44]);
  });

  it("knows nothing for another place or for columns it has not seen", () => {
    expect(widthsFor(undefined, ["name"], 1122)).toBeNull();
    expect(widthsFor(KEPT, ["name", "sent", "bought"], 900)).toBeNull();
    expect(widthsFor(KEPT, ["name", "sent", "replied", "bought"], 1122)).toBeNull();
    expect(widthsFor(KEPT, ["sent", "bought"], 1122)).toBeNull();
    expect(widthsFor(KEPT, ["name", "bought", "sent"], 1122)).toBeNull();
  });
});
