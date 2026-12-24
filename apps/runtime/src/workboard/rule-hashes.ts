/** Put in by the production build (scripts/build-production.mjs): kind → hash of its code with everything it calls. */
declare const WB_RULE_HASHES: Record<string, string> | undefined;

/**
 * What each kind is computed by, the days of sales (`day`) and the ready reviews (`review`). Another hash after a deploy — the kind's rows are computed
 * anew. Run from the sources every kind has one name, and a changed formula is asked for by hand (`cli workboard:rebuild`).
 * `wire` is no kind but how any row is cut for its reader: nothing is computed anew for it.
 */
export function wbRuleHash(kind: string): string {
  if (typeof WB_RULE_HASHES === "undefined") return "sources";
  const hash = WB_RULE_HASHES[kind];
  if (hash === undefined) throw new Error(`The build has no formula hash of ${kind}`);
  return hash;
}
