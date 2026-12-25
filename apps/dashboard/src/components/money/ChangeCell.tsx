import { Delta, type DeltaProps } from "@agency_hub_core/ui";

/** The «Изменение» column of an income table: the sum, and its percent as a mark of its own. */
export function ChangeCell({ mills, pct }: Pick<DeltaProps, "mills" | "pct">) {
  return (
    <td className="ui-table__num">
      <Delta mills={mills} />{" "}
      {pct != null && <Delta pct={pct} className="change-pct" />}
    </td>
  );
}
