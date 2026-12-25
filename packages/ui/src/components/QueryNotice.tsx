import { formatTimeOfDay } from "@agency_hub_core/look/format";
import { Button } from "./Button.js";
import { Notice } from "./Notice.js";

/** «Не удалось обновить. Показаны данные на 23:15.», or without the time when it is not known. */
export function staleDataText(at?: string | number | Date | undefined): string {
  return at === undefined || at === 0 ? "Не удалось обновить. Показаны прежние данные." : `Не удалось обновить. Показаны данные на ${formatTimeOfDay(at)}.`;
}

/** A read that failed, over what the screen still shows: the same words everywhere. Data that were there stay. */
export function QueryNotice({ error, stale, retry, at, className }: {
  error: boolean;
  /** Something read before is still on screen. */
  stale: boolean;
  retry: () => unknown;
  /** When the data on screen were read (`dataUpdatedAt`). */
  at?: string | number | Date | undefined;
  className?: string;
}) {
  if (!error) return null;
  return (
    <Notice tone="warning" role="alert" className={className} action={<Button size="sm" onClick={() => void retry()}>Повторить</Button>}>
      {stale ? staleDataText(at) : "Hub не ответил. Числа не пришли. Это не ноль."}
    </Notice>
  );
}
