import {
  listHandinNames, listMatterPageLabels, listPersonNames, listStandingSwapQuestionIds, type Database, type DeciderFacts, type TeamQuestionRow,
} from "@agency_hub_core/db";
import type { QuestionParties, TeamQuestionKind, WbQuestionAsk, WbQuestionSwap } from "@agency_hub_core/shared";

import { slotTime } from "./people/person-rules.ts";
import { deciderOf, personsOfLogins, type Decider } from "./team-rules.ts";

/** A question with everything any of its readers sees, whoever asks: the service's answers and Workboard's rows are made of it. */
export interface TeamQuestionDoc {
  row: TeamQuestionRow;
  ask: WbQuestionAsk;
  swap: WbQuestionSwap | null;
}

/**
 * Who decides a question NOW: the rule (`deciderOf` of the page's model, kind `work`, the asker and a swap's absent
 * person as sides) at the moment of reading and answering — the decider stored at asking is history. «График» (a lead's
 * proposal of the standing schedule) is always the owner's.
 */
export function deciderNow(facts: DeciderFacts, row: TeamQuestionRow): Decider {
  if (row.kind === "schedule") return { kind: "owner" };
  const sides = personsOfLogins(facts, [row.askerUserId]);
  if (row.swap !== null && !sides.includes(row.swap.absentPersonId)) sides.push(row.swap.absentPersonId);
  return deciderOf(facts, row.modelId, "work", sides);
}

/** Whose the question is now (`readsQuestion`, `decidesQuestion`). */
export function questionParties(facts: DeciderFacts, row: TeamQuestionRow): QuestionParties & Pick<WbQuestionAsk, "decider"> {
  const decider = deciderNow(facts, row);
  return {
    asker: { userId: row.askerUserId },
    askedOf: row.deciderUserId === null ? null : { userId: row.deciderUserId },
    decider: decider.kind === "owner" ? null : { personId: decider.personId, name: decider.name },
    coverPersonId: row.swap?.coverPersonId ?? null,
  };
}

export async function teamQuestionDocs(db: Database, facts: DeciderFacts, rows: readonly TeamQuestionRow[]): Promise<TeamQuestionDoc[]> {
  const swaps = rows.filter((row) => row.swap !== null);
  const [names, people, labels, standing] = await Promise.all([
    listHandinNames(db, rows.flatMap((row) => [row.askerUserId, row.deciderUserId, row.answeredByUserId].filter((id): id is number => id !== null))),
    listPersonNames(db, swaps.flatMap((row) => [row.swap!.absentPersonId, row.swap!.coverPersonId])),
    swaps.length === 0 ? new Map<number, string>() : listMatterPageLabels(db).then((pages) => pages.labelOf),
    listStandingSwapQuestionIds(db, swaps.map((row) => row.id)),
  ]);
  const nameOf = (userId: number) => names.get(userId) ?? `#${userId}`;
  const person = (id: number) => people.get(id) ?? { code: "", name: `#${id}` };
  return rows.map((row) => {
    const { asker, askedOf, decider, coverPersonId } = questionParties(facts, row);
    const approved = row.answer === "yes" && standing.has(row.id);
    return {
      row,
      ask: {
        kind: row.kind as TeamQuestionKind,
        text: row.text,
        pageLabel: row.pageLabel,
        fan: row.fanRef === null && row.fanName === null ? null : { fanRef: row.fanRef, name: row.fanName },
        asker: { ...asker, name: nameOf(asker.userId) },
        askedOf: askedOf && { ...askedOf, name: nameOf(askedOf.userId) },
        decider,
        door: row.door,
        askedAt: row.askedAt.toISOString(),
        state: row.state,
        answer: row.answer,
        answerText: row.answerText,
        answeredBy: row.answeredByUserId === null ? null : nameOf(row.answeredByUserId),
        answeredAt: row.answeredAt?.toISOString() ?? null,
        seen: row.seenAt !== null,
        coverPersonId,
      },
      swap: row.swap === null ? null : {
        date: row.swap.date,
        pageIds: row.swap.pageIds,
        pages: row.swap.pageIds.map((id) => labels.get(id) ?? `#${id}`),
        start: slotTime(row.swap.startMinute),
        end: slotTime(row.swap.endMinute),
        absent: person(row.swap.absentPersonId),
        cover: person(row.swap.coverPersonId),
        approved,
        revoked: row.answer === "yes" && !approved,
      },
    };
  });
}
