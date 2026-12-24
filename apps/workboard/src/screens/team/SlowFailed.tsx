import { Button, Notice } from "@agency_hub_core/ui";

/** Shared by the team list and a person's card. */
export function SlowFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <Notice tone="warning" role="alert" action={<Button size="sm" onClick={onRetry}>Повторить</Button>}>
      Не удалось загрузить показатели переписки за смены.
    </Notice>
  );
}
