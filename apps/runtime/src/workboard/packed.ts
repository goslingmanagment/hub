/**
 * What a kind keeps of facts that a pure function of services/ reads back (`forViewer`): a `Date`, a `Map` and a `Set` as
 * jsonb can hold them. A map and a set go in the order of their keys, so the hash of a row does not see how it was filled.
 */
declare const of: unique symbol;
export type Packed<T> = { readonly [of]: T };

export const pack = <T>(value: T): Packed<T> => packed(value) as Packed<T>;
export const unpack = <T>(value: Packed<T>): T => unpacked(value) as T;

function packed(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof Map) return { $map: [...value as Map<string | number, unknown>].sort(([left], [right]) => order(left, right)).map(([key, one]) => [key, packed(one)]) };
  if (value instanceof Set) return { $set: [...value as Set<string | number>].sort(order) };
  if (Array.isArray(value)) return value.map(packed);
  return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, packed(one)]));
}

function unpacked(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(unpacked);
  if ("$date" in value) return new Date(value.$date as string);
  if ("$map" in value) return new Map((value.$map as [unknown, unknown][]).map(([key, one]) => [key, unpacked(one)]));
  if ("$set" in value) return new Set(value.$set as unknown[]);
  return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, unpacked(one)]));
}

const order = (left: string | number, right: string | number) => (left < right ? -1 : left > right ? 1 : 0);
