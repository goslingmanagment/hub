import { Link, useParams } from "react-router";
import { useAdminConfig } from "@/api/adminConfig";
import { Card, EmptyState, KeyValue, LinkButton, StatusBadge } from "@agency_hub_core/ui";
import { PageHeader } from "@/components/ui/PageHeader";
import { ConfigurationTab } from "../ConfigurationTab.js";
import { findHubFeature } from "../featureCatalog.js";
import { featureState, featureStatus } from "../featuresView.js";

/**
 * One AI feature's parameters: what it is now and what switching it off would do,
 * then the same rows and editors as «Все параметры», only this feature's keys
 * (design/screens/settings.md §5). Every switch here asks a second press: they
 * change the AI's answers. The target of a write is the row's key.
 */
export function FeatureParamsPage() {
  const { featureId } = useParams<{ featureId: string }>();
  const feature = findHubFeature(featureId);
  const query = useAdminConfig();

  if (!feature) {
    return (
      <>
        <PageHeader title="Такой функции нет" />
        <div className="stack">
          <EmptyState title="Такой функции нет" action={<LinkButton size="sm" to="/settings/ai/features">К функциям ИИ</LinkButton>}>
            Возможно, ссылка устарела.
          </EmptyState>
        </div>
      </>
    );
  }

  const current = query.data ? featureState(feature, query.data) : null;
  const status = current ? featureStatus(feature, current) : null;

  return (
    <>
      <PageHeader
        title={feature.title}
        description={feature.summary}
        fresh={query.data ? { at: query.data.generatedAt, onRefresh: () => void query.refetch(), refreshing: query.isFetching } : undefined}
      />
      <div className="stack">
        <Card aria-label="Состояние функции">
          <KeyValue items={[
            {
              label: "Сейчас",
              value: current && status
                ? <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1"><StatusBadge status={status.word} /><span>{current.detail}</span></span>
                : null,
            },
            { label: "Если отключить", value: feature.consequence },
          ]} />
          <Link className="hub-drill mt-3" to={feature.evidenceHref}>{feature.evidenceLabel}</Link>
        </Card>
        <ConfigurationTab feature={feature} />
      </div>
    </>
  );
}
