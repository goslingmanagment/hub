import { expect, it } from "vitest";

import { fanPulseListQuerySchema } from "@agency_hub_core/contracts";

// A queue of «Пульс» by parts, as a screen that asks Hub for them has it.

it("takes the longest cursor Hub gives", () => {
  expect(fanPulseListQuerySchema.safeParse({ queue: "shift", limit: 50, cursor: "c".repeat(300) }).success).toBe(true);
  expect(fanPulseListQuerySchema.safeParse({ queue: "shift", limit: 50, cursor: "c".repeat(513) }).success).toBe(false);
});
