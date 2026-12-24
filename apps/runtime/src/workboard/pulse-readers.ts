import type { WbViewer } from "@agency_hub_core/shared";

/**
 * A fan of «Пульс» is one row for everybody, and four things in it are the reader's own: whether the fan is being talked to
 * on another page OPEN TO THEM, who of the team wrote to them last on those pages, whether the queued task is in their hand,
 * and which of the messages are theirs. The answers of the rule for everyone these may differ for lie side by side, and
 * `forViewer` takes one: neither the other pages nor whose the others are ever leave the server.
 */
export interface PulseReaders<T> extends PulseAnswers<T> {
  /** What the model's other pages add, for whoever has one of them open. */
  beside: {
    /** The pages where the fan is being talked to. */
    busy: number[];
    /** The pages the team wrote to them on, the latest first: a reader's is the first of those open to them. */
    contacts: number[];
    answers: (PulseAnswers<T> & { elsewhere: boolean; contact: number | null })[];
  } | null;
}

interface PulseAnswers<T> {
  /** For whoever none of it is about. */
  base: T;
  /** By all the logins of a person. */
  own: { logins: number[]; value: T }[];
}

/** Who a row is answered for: `contact` — the page of the team's last message on the others, null — none of theirs. */
export interface PulseAsker { elsewhere: boolean; contact: number | null; logins: readonly number[] }

export function forReader<T>(readers: PulseReaders<T>, page: number, viewer: Pick<WbViewer, "userId" | "relatedPages">): T {
  const { base, own } = besideOf(readers, viewer.relatedPages.get(page)) ?? readers;
  return own.find((one) => one.logins.includes(viewer.userId))?.value ?? base;
}

function besideOf<T>({ beside }: PulseReaders<T>, open: ReadonlySet<number> | undefined): PulseAnswers<T> | null {
  if (beside === null || open === undefined) return null;
  const elsewhere = beside.busy.some((id) => open.has(id));
  const contact = beside.contacts.find((id) => open.has(id)) ?? null;
  return beside.answers.find((one) => one.elsewhere === elsewhere && one.contact === contact) ?? null;
}

/** What `answer` gives everyone these may be: `hands` — the people with a message or a task here, by their logins. A person
 * with the answer of everybody else is not named. */
export function answersFor<T>(
  hands: readonly (readonly number[])[], { busy, contacts }: { busy: readonly number[]; contacts: readonly number[] }, answer: (asker: PulseAsker) => T,
): PulseReaders<T> {
  const among = (elsewhere: boolean, contact: number | null): PulseAnswers<T> => {
    const base = answer({ elsewhere, contact, logins: [] });
    const same = JSON.stringify(base);
    const own = hands.map((logins) => ({ logins: [...logins], value: answer({ elsewhere, contact, logins }) })).filter(({ value }) => JSON.stringify(value) !== same);
    return { base, own };
  };
  const cases = [false, true].flatMap((elsewhere) => [null, ...contacts].map((contact) => ({ elsewhere, contact })))
    .filter(({ elsewhere, contact }) => (elsewhere ? busy.length > 0 : contact !== null && !busy.includes(contact)));
  return {
    ...among(false, null),
    beside: cases.length === 0 ? null : {
      busy: [...busy], contacts: [...contacts], answers: cases.map(({ elsewhere, contact }) => ({ elsewhere, contact, ...among(elsewhere, contact) })),
    },
  };
}

/** Every answer turned into another. */
export function mapReaders<T, R>({ beside, ...rest }: PulseReaders<T>, map: (value: T) => R): PulseReaders<R> {
  const each = ({ base, own }: PulseAnswers<T>): PulseAnswers<R> => ({ base: map(base), own: own.map(({ logins, value }) => ({ logins, value: map(value) })) });
  return {
    ...each(rest),
    beside: beside && { ...beside, answers: beside.answers.map(({ elsewhere, contact, ...one }) => ({ elsewhere, contact, ...each(one) })) },
  };
}
