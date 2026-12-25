import type { ReactNode } from "react";
import "./compare.css";

/** One's own numbers beside others': the names, then one's own, then the rest. */
export function Compare({ head, rows }: { head: readonly ReactNode[]; rows: readonly (readonly [string, ...ReactNode[]])[] }) {
  return (
    <div className="wb-compare" data-columns={head.length}>
      <div>{head.map((words, index) => <small key={index}>{words}</small>)}</div>
      {rows.map(([name, own, ...others]) => (
        <div key={name}>
          <span>{name}</span>
          <b>{own}</b>
          {others.map((value, index) => <span key={index}>{value}</span>)}
        </div>
      ))}
    </div>
  );
}
