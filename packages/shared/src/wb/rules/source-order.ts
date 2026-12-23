/** Members stand in the order they came. */
export function byArrival(left: { linked: string; id: number }, right: { linked: string; id: number }): number {
  return Date.parse(left.linked) - Date.parse(right.linked) || left.id - right.id;
}

/** Member → number: the one the review gave, and for the rest the next ones. Late arrivals can predate visible rows; their
 * membership ids, unlike subscription dates, only grow, so a number once shown stays theirs. */
export function sourceNumbers(members: readonly { id: number; number: number | null }[]): Map<number, number> {
  let last = members.reduce((max, { number }) => Math.max(max, number ?? 0), 0);
  return new Map([...members].sort((left, right) => left.id - right.id).map(({ id, number }) => [id, number || (last += 1)]));
}
