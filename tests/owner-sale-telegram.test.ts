import { expect, it } from "vitest";
import { adminPersonUpdateBodySchema, agentPersonProposalBodySchema } from "@agency_hub_core/contracts";

it("requires a standalone confirmed change, never an agent proposal", () => {
  const change = { primaryId: 101, expectedId: null, userId: 202, confirmed: true };
  const valid = (saleTelegram: unknown) => adminPersonUpdateBodySchema.safeParse({ saleTelegram }).success;
  expect(valid(change)).toBe(true);
  expect(valid({ ...change, userId: null, expectedId: 202 })).toBe(true);
  for (const userId of [0, -1, 2.5, "202", Number.MAX_SAFE_INTEGER + 1]) expect(valid({ ...change, userId })).toBe(false);
  for (const confirmed of [false, undefined, "true"]) expect(valid({ ...change, confirmed })).toBe(false);
  expect(valid({ ...change, expectedId: undefined })).toBe(false);
  expect(adminPersonUpdateBodySchema.safeParse({ saleTelegram: change, telegram: { userId: 303 } }).success).toBe(false);
  expect(agentPersonProposalBodySchema.safeParse({
    kind: "update", personCode: "boss", reason: "a request", change: { saleTelegram: change, displayName: "Boss" },
  }).success).toBe(false);
});
