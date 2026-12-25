import type { SyncDiagnosis } from "@agency_hub_core/contracts";
import { Disclosure, LinkButton, Notice } from "@agency_hub_core/ui";
import { getDiagnosisHeadline } from "@/pages/settings/sync/syncBlockDisplay";

const HEADLINES: Readonly<Record<string, string>> = {
  auth_blocked: "Доступ через OnlyFans API больше не действует",
};

/** What the server diagnosed of an OnlyFans page, in Russian; its own English under «Подробнее». */
export function SyncDiagnosisHeadline({ diagnosis }: { diagnosis: SyncDiagnosis }) {
  return (
    <Notice
      tone={diagnosis.severity === "warning" ? "warning" : "danger"}
      action={<LinkButton size="sm" to="/system/onlyfans-api">Что делать</LinkButton>}
    >
      {HEADLINES[diagnosis.code] ?? getDiagnosisHeadline(diagnosis)}.
      <Disclosure summary="Подробнее"><p lang="en">{diagnosis.detail}</p></Disclosure>
    </Notice>
  );
}
