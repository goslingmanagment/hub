/**
 * Where two JSON answers differ, as paths with no values: `sales[].homes[].userId`. A list is compared place by place; one
 * of another length says `sales.length`, and its elements are matched by `id`-like keys where every one has it, so a single
 * missing row is one difference and not all that follow. Pure.
 */
export function differingPaths(before: unknown, after: unknown): Map<string, number> {
  const paths = new Map<string, number>();
  const note = (path: string) => paths.set(path, (paths.get(path) ?? 0) + 1);
  const walk = (old: unknown, fresh: unknown, path: string): void => {
    if (Object.is(old, fresh)) return;
    if (Array.isArray(old) && Array.isArray(fresh)) {
      if (old.length === fresh.length) {
        old.forEach((one, index) => walk(one, fresh[index], `${path}[]`));
        return;
      }
      note(`${path}.length`);
      const key = keyOf([...old, ...fresh]);
      if (key === null) return;
      const known = new Map(fresh.map((one) => [(one as Fields)[key], one]));
      for (const one of old) if (known.has((one as Fields)[key])) walk(one, known.get((one as Fields)[key]), `${path}[]`);
      return;
    }
    if (isFields(old) && isFields(fresh)) {
      // A field that is `undefined` is not on the wire: the same as none.
      for (const name of new Set([...Object.keys(old), ...Object.keys(fresh)])) walk(old[name], fresh[name], path === "" ? name : `${path}.${name}`);
      return;
    }
    note(path === "" ? "(all)" : path);
  };
  walk(before, after, "");
  return paths;
}

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);

const KEYS = ["id", "key", "transactionId", "shiftId", "userId", "personId", "pageId", "day"];

function keyOf(rows: readonly unknown[]): string | null {
  if (!rows.every(isFields)) return null;
  return KEYS.find((name) => rows.every((row) => typeof row[name] === "string" || typeof row[name] === "number")) ?? null;
}
