/**
 * What each stood at in the period before, from Hub's answer, beside the period as the rows tell it; whoever worked in the
 * period before alone stands last. Pure.
 */
export function withPrevious<One extends { previous: unknown }>(own: readonly One[], asked: readonly One[], keyOf: (one: One) => string | number): One[] {
  const before = new Map(asked.map((one) => [keyOf(one), one]));
  const here = new Set(own.map(keyOf));
  return [
    ...own.map((one) => ({ ...one, previous: before.get(keyOf(one))?.previous ?? null })),
    ...asked.filter((one) => !here.has(keyOf(one))),
  ];
}
