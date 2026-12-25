import { formatCount } from "@agency_hub_core/look/format";
import { Button } from "./Button.js";

/** The foot of a list read by pages: «51–100 из 1 240» and the two steps. */
export function Pagination({ offset, limit, total, onPageChange }: {
  offset: number;
  limit: number;
  total: number;
  onPageChange: (offset: number) => void;
}) {
  const end = Math.min(offset + limit, total);
  return (
    <div className="ui-pager">
      <span>{total === 0 ? "Нет записей" : `${formatCount(offset + 1)}–${formatCount(end)} из ${formatCount(total)}`}</span>
      <Button size="sm" disabled={offset === 0} onClick={() => onPageChange(Math.max(0, offset - limit))}>Назад</Button>
      <Button size="sm" disabled={end >= total} onClick={() => onPageChange(offset + limit)}>Далее</Button>
    </div>
  );
}
