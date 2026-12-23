import { readWbLedgerBody } from "@agency_hub_core/db";
import type { WbLedgerQuestionDoc } from "@agency_hub_core/shared";

import { ledgerQuestionsSchema, openQuestionsOf } from "../../services/ledger-question-rules.ts";
import type { WbKind } from "../kind.ts";

const OPEN = "open";

type Questions = NonNullable<WbLedgerQuestionDoc["questions"]>;

/** The list the ledger answers with, one row: no question is open, and the ledger was not read, are not the same. */
export const ledgerQuestionKind: WbKind<Record<string, never>, Questions | null> = {
  kind: "ledgerQuestion",
  lane: "work",
  stage: 4,
  schema: 1,
  inputs: [{ table: "wb_ledger_raw", keysOf: async (marks) => (marks.some((mark) => mark.ref === "questions") ? [OPEN] : []) }],
  allKeys: async () => [OPEN],
  async compute(db, keys) {
    const body = await readWbLedgerBody(db, { feed: "questions", scope: "" });
    if (body === undefined || !keys.includes(OPEN)) return [];
    return [{ key: OPEN, pageId: null, userId: null, day: null, doc: {}, ownerDoc: questionsOf(body), audience: { owner: true }, dueAt: null }];
  },
  forViewer: ({ ownerDoc }): WbLedgerQuestionDoc => (ownerDoc === null ? {} : { questions: ownerDoc }),
};

function questionsOf(body: unknown): Questions | null {
  const read = ledgerQuestionsSchema.safeParse(body);
  const open = read.success ? openQuestionsOf(read.data.questions) : null;
  return open === null || "timeless" in open ? null : open;
}
