import { useQuery } from "@tanstack/react-query";
import { ofapiCollectionQueryOptions } from "@/api/ofapiCollection";
import { DisclosureCard } from "@/components/ui/DisclosureCard";
import { PageHeader } from "@/components/ui/PageHeader";
import { Card } from "@agency_hub_core/ui";
import { freshOf, useOfapi } from "../shared.js";
import { KeyScopeCard } from "./KeyScopeCard.js";
import { OfapiBannedWords } from "./OfapiBannedWords.js";
import { OfapiOffBar } from "./OfapiOffBar.js";
import { OfapiStoredReads } from "./OfapiStoredReads.js";
import { OfapiWebhookRecovery } from "./OfapiWebhookRecovery.js";

/** «OnlyFans API → События и ключ»: events and their recovery, the key's rights, the dictionary, stored answers (§10). */
export function ToolsPage() {
  const ofapi = useOfapi();
  const collection = useQuery(ofapiCollectionQueryOptions());
  const pages = collection.data?.pages ?? [];
  return (
    <div className="space-y-6 sys-screen">
      <PageHeader fresh={freshOf(collection, [], ofapi.status === "off")} />
      <OfapiOffBar ofapi={ofapi} />
      <DisclosureCard title="События и восстановление" description="История доставок и повтор пропущенных.">
        <div className="ui-card__body"><OfapiWebhookRecovery blocked={ofapi.block} /></div>
      </DisclosureCard>
      <DisclosureCard title="Права ключа" description="Что разрешено текущему ключу.">
        <div className="ui-card__body"><KeyScopeCard blocked={ofapi.block} /></div>
      </DisclosureCard>
      <Card
        title="Словарь запрещённых слов"
        description="Подсказки для редактора сообщений: текст не меняется сам. Hub ищет буквальные совпадения, сложные правила проверяет OnlyFans API при отправке."
      >
        <OfapiBannedWords blocked={ofapi.block} />
      </Card>
      <DisclosureCard title="Сохранённые ответы и участники списков" description="Что Hub уже получил от OnlyFans API, только чтение из базы Hub.">
        <div className="ui-card__body"><OfapiStoredReads pages={pages} /></div>
      </DisclosureCard>
    </div>
  );
}
