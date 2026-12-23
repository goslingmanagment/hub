/**
 * One text for one value: keys in one order, so the hash of a row says whether its content changed and nothing else.
 *
 * It reads what jsonb keeps and refuses the rest, naming the place and never the value: a `Date` (a row holds ISO text),
 * a bigint (mills go as a whole number below 2^53), NaN and the infinities, a whole number past 2^53, a class of any
 * kind. A key whose value is undefined is no key, as in JSON; undefined inside a list is a mistake.
 */
export function wbCanonicalJson(value: unknown): string {
  return write(value, "$");
}

function write(value: unknown, at: string): string {
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) throw refused(at, "a number JSON does not keep");
      return JSON.stringify(value);
    case "object":
      if (value === null) return "null";
      if (Array.isArray(value)) return `[${Array.from(value, (item: unknown, index) => write(item, `${at}[${index}]`)).join(",")}]`;
      if (!isPlain(value)) throw refused(at, value.constructor?.name ?? "an object");
      return `{${Object.keys(value).sort().flatMap((key) => {
        const item = value[key];
        return item === undefined ? [] : [`${JSON.stringify(key)}:${write(item, `${at}.${key}`)}`];
      }).join(",")}}`;
    default:
      throw refused(at, typeof value);
  }
}

function isPlain(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const refused = (at: string, what: string) => new TypeError(`Not a row's JSON at ${at}: ${what}`);
