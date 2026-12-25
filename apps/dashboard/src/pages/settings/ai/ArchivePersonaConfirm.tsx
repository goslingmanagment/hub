import { toast } from "sonner";
import type { AdminAiPersona } from "@agency_hub_core/contracts";
import { useAdminArchiveAiPersona } from "@/api/adminAiPersonas";
import { Confirm } from "@agency_hub_core/ui";
import { isConflict, isUnknownOutcome, UNKNOWN_OUTCOME } from "@agency_hub_core/ui/settingsFeedback";

/**
 * «В архив», the same on the list and on the persona: the version the row was
 * read with goes as `expectedVersion`, the target is the row's or the path's key.
 */
export function ArchivePersonaConfirm({ persona, onClose, onArchived }: {
  persona: AdminAiPersona;
  onClose: () => void;
  onArchived?: () => void;
}) {
  const archive = useAdminArchiveAiPersona(persona.key);

  function handleConfirm() {
    archive.mutate(persona.version, {
      onSuccess: () => {
        toast.success("Персона в архиве");
        onClose();
        onArchived?.();
      },
    });
  }

  const error = archive.error && (
    isConflict(archive.error)
      ? "Персону успели изменить в другом окне. Список обновлён, откройте её снова."
      : isUnknownOutcome(archive.error)
        ? `${UNKNOWN_OUTCOME} Обновите список и проверьте.`
        : "Не удалось убрать персону в архив."
  );

  return (
    <Confirm
      title={`Убрать «${persona.displayName}» в архив?`}
      message="Персона останется в списке как архивная, но чаттеры больше не смогут её выбрать."
      facts={[{ label: "Отменить", value: "Нельзя: вернуть персону из архива в консоли пока нельзя" }]}
      confirmLabel="В архив"
      pendingLabel="Убираем…"
      error={error}
      isPending={archive.isPending}
      onConfirm={handleConfirm}
      onClose={onClose}
    />
  );
}
