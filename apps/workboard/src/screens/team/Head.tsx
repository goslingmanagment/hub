import type { ReactNode } from "react";

/**
 * A narrow header splits at a chosen point («Темп / за 10 мин»).
 * The optional line below it gives the scope, such as «вся смена».
 */
export function Head({ lines, sub }: { lines: readonly [string, string?]; sub?: string | readonly string[] }): ReactNode {
  const [first, second] = lines;
  const subs = sub === undefined ? [] : typeof sub === "string" ? [sub] : sub;
  return (
    <span className="people-head">
      {first}
      {/* On a wide screen a split label stands in one line again. */}
      {second !== undefined && <>{" "}<br className="people-head__break" />{second}</>}
      {subs.map((line) => <span key={line}><br /><span className="people-head__sub">{line}</span></span>)}
    </span>
  );
}
