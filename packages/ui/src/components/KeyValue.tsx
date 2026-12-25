import type { ReactNode } from "react";
import { cx } from "./cx.js";

export interface KeyValueItem {
  label: ReactNode;
  value: ReactNode;
}

/** Properties of one object: a label column and the values. No value: «—». */
export function KeyValue({ items, className }: { items: readonly KeyValueItem[]; className?: string }) {
  return (
    <dl className={cx("ui-kv", className)}>
      {items.map((item, index) => (
        <div key={index} style={{ display: "contents" }}>
          <dt>{item.label}</dt>
          <dd>{item.value === "" ? "—" : item.value ?? "—"}</dd>
        </div>
      ))}
    </dl>
  );
}
