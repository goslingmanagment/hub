import { describe, expect, it } from "vitest";

import { onShiftByPage, type CustomOrderRow, type CustomOrderSelfChangeRow, type GoingShiftRow, type TeamFacts } from "@agency_hub_core/db";
import { wbCanonicalJson } from "@agency_hub_core/shared";

import { customDocOf } from "../apps/runtime/src/services/custom-orders/docs.ts";
import { customDueAt } from "../apps/runtime/src/workboard/kinds/custom.ts";
import { customDetailDueAt } from "../apps/runtime/src/workboard/kinds/customDetail.ts";
import { findingDueAt } from "../apps/runtime/src/workboard/kinds/finding.ts";

// What the rows of customs change by time alone. A moment named too late is a board that is wrong until something else happens.

const MINUTE = 60_000;
const DAY = 86_400_000;
const at = (text: string) => new Date(`${text}+03:00`);

const order: CustomOrderRow = {
  id: 1, pageId: 5, pageLabel: "mia-1", platform: "fansly", modelName: "Mia", modelSlug: "mia", fanId: 3, fanRef: "7001", fanUsername: "bob", fanDisplayName: "Bob",
  buyer: null, fanErasedAt: null, conversationRef: null, card: { task: "A clip" }, deadlineOn: "2026-12-11", state: "shot", stateAt: at("2026-12-10T01:00:00"),
  stateNote: null, stateRef: null, givenMessageRef: null, givenAt: null, givenBy: null, acceptedByUserId: null, acceptedBy: null, acceptedByName: null, origin: "workboard",
  contentopsRef: null, sourceText: null, partsDone: ["video"], shotByHandAt: null, personFields: [], version: 1, openRevisions: 0,
  createdAt: at("2026-12-01T10:00:00"), updatedAt: at("2026-12-10T01:00:00"), paidGrossMills: 0, paidNetMills: 0, payments: 0, firstPaidAt: null, paymentReversed: false,
  telegramRefs: [], priceMills: null, deadlineDefault: false, paidWord: null, holdReason: null, fanAskedAt: null, fanAskedRef: null, issue: null, sentAt: null, sentMessageRef: null,
};
const team: TeamFacts = {
  pages: [{ pageId: 5, modelId: 10 }], models: [{ modelId: 10, slug: "mia", name: "Mia" }], working: [], roles: [],
  logins: [{ userId: 7, personId: 1 }, { userId: 8, personId: 2 }], people: [{ personId: 1, name: "Zoe", role: "chatter" }, { personId: 2, name: "Ann", role: "chatter" }],
};
const step = (id: number, when: string): CustomOrderSelfChangeRow => (
  { id, orderId: 1, event: "custom_order.given", door: "system", actorAgentKeyId: null, changes: {}, at: at(when), applied: null });
const steps = [step(1, "2026-12-09T09:15:20"), step(2, "2026-12-09T23:59:59"), step(3, "2026-12-10T06:00:00")];
const shift = (userId: number, startedAt: string, endedAt: string): GoingShiftRow => ({ userId, pageLabel: "mia-1", startedAt: at(startedAt), endedAt: at(endedAt) });
const shifts = [shift(7, "2026-12-10T04:00:00", "2026-12-10T06:58:10"), shift(8, "2026-12-10T00:00:00", "2026-12-10T07:01:00")];

describe("the rows of customs", () => {
  it("an order is right at every minute of a day, computed only when it said it would change", () => {
    const doc = (now: Date) => wbCanonicalJson(customDocOf(order, { facts: team, fallback: null }, onShiftByPage(shifts, now), steps.filter((one) => one.at.getTime() >= now.getTime() - DAY)));
    const start = at("2026-12-10T07:03:30");
    let row = { doc: doc(start), dueAt: customDueAt(steps.filter((one) => one.at.getTime() >= start.getTime() - DAY), shifts, start) };
    const turns: string[] = [];
    for (let ms = start.getTime(); ms <= start.getTime() + DAY; ms += MINUTE) {
      const now = new Date(ms);
      if (row.dueAt !== null && row.dueAt.getTime() <= ms) {
        turns.push(new Date(row.dueAt.getTime() + 3 * 60 * MINUTE).toISOString().slice(5, 19));
        expect(doc(row.dueAt), now.toISOString()).not.toBe(row.doc);
        row = { doc: doc(now), dueAt: customDueAt(steps.filter((one) => one.at.getTime() >= ms - DAY), shifts, now) };
      }
      expect(doc(now), now.toISOString()).toBe(row.doc);
    }
    // The newest shift ends by silence, then the other; the steps leave one by one.
    expect(turns).toEqual(["12-10T07:28:10", "12-10T07:31:00", "12-10T09:15:20", "12-10T23:59:59", "12-11T06:00:00"]);
    expect(customDueAt([], [], start)).toBeNull();
  });

  it("an order's page waits for the oldest sale it offers, a finding for the end of its two weeks", () => {
    const sale = (when: string) => ({ transactionRef: "1", kind: "tip", grossMills: 1, netMills: 1, at: at(when).toISOString(), note: null });
    const due = customDetailDueAt({ paymentSuggestions: [sale("2026-12-05T10:00:00"), sale("2026-12-01T10:00:00")] })!;
    expect(due.getTime() - at("2026-12-31T10:00:00").getTime()).toBe(1);
    expect(customDetailDueAt({ paymentSuggestions: [] })).toBeNull();
    const resolvedAt = at("2026-12-01T10:00:00");
    expect(findingDueAt({ status: "dismissed", resolvedAt })!.getTime() - at("2026-12-15T10:00:00").getTime()).toBe(1);
    expect(findingDueAt({ status: "open", resolvedAt: null })).toBeNull();
  });
});
