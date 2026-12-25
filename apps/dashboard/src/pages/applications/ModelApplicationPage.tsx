import { useParams } from "react-router";
import type { KernelOperationResponse } from "@agency_hub_core/contracts";
import { useModelApplication } from "@/api/modelApplications";
import { KernelApiError } from "@/api/sdk";
import { Card, EmptyState, ErrorState, LinkButton, Notice, QueryNotice, StatusBadge, TableSkeleton } from "@agency_hub_core/ui";
import { PageHeader } from "@/components/ui/PageHeader";
import { SectionIndex } from "@/components/ui/SectionIndex";
import { formatDateTime, formatMomentAgo } from "@agency_hub_core/look/format";
import { FillingProgress, applicationStatusWord } from "./ModelApplicationsPage";

/**
 * Команда → Анкеты → one questionnaire: its answers by section, refreshed every
 * 5 s while open. A sent one shows what was sent; one in progress the latest
 * answers its page saved.
 */

type Answer = KernelOperationResponse<"adminModelApplication">["answers"][number];

const GOOGLE_WORD: Readonly<Record<"recorded" | "failed" | "skipped", string>> = {
  recorded: "записана",
  failed: "не записана",
  skipped: "не отправлялась",
};

/** Non-empty answers grouped by section, in the questionnaire's order. */
export function answersBySection(answers: readonly Answer[]): { section: string; answers: Answer[] }[] {
  const groups = new Map<string, Answer[]>();
  for (const answer of answers) {
    if (answer.value.trim() === "") continue;
    const list = groups.get(answer.section) ?? [];
    list.push(answer);
    groups.set(answer.section, list);
  }
  return [...groups].map(([section, list]) => ({ section, answers: list }));
}

export function ModelApplicationPage() {
  const { ref } = useParams<{ ref: string }>();
  const { data, error, isLoading, isError, isFetching, refetch, dataUpdatedAt } = useModelApplication(ref);

  if (!data) {
    if (error instanceof KernelApiError && (error.status === 404 || error.status === 400)) {
      return (
        <div className="stack">
          <PageHeader title="Анкета не найдена" />
          <EmptyState title="Анкета не найдена" action={<LinkButton size="sm" to="/team/applications">К анкетам</LinkButton>}>
            Возможно, ссылка устарела или в ней опечатка.
          </EmptyState>
        </div>
      );
    }
    return (
      <div className="stack">
        {isLoading ? <TableSkeleton rows={8} columns={2} /> : <ErrorState onRetry={refetch} />}
      </div>
    );
  }

  const now = Date.parse(data.serverNow);
  const groups = answersBySection(data.answers);
  return (
    <div className="stack">
      <PageHeader
        title={data.name ?? "Анкета без имени"}
        fresh={{ at: dataUpdatedAt, onRefresh: () => void refetch(), refreshing: isFetching }}
      />
      <QueryNotice error={isError} stale retry={refetch} at={dataUpdatedAt} />
      <Card aria-label="Состояние анкеты">
        <div className="application-summary">
          <div>
            <StatusBadge status={applicationStatusWord(data)} />
            {data.section && <strong>{data.section}</strong>}
            <FillingProgress item={data} />
          </div>
          <div className="hub-meta">
            <span>Начала {formatDateTime(data.startedAt, { yearUnlessCurrent: true })}</span>
            <span title={formatDateTime(data.updatedAt)}>Обновлено {formatMomentAgo(data.updatedAt, now)}</span>
            {data.googleStatus && <span>Google-форма {GOOGLE_WORD[data.googleStatus]}</span>}
          </div>
          {data.googleStatus === "failed" && data.googleError && <Notice>{data.googleError}</Notice>}
          {data.answersFrom === "snapshot" && <p className="hub-meta">Черновик. Ответы обновляются при сохранении на сайте.</p>}
        </div>
      </Card>
      {groups.length === 0 ? (
        <EmptyState title={data.answersFrom === "none" ? "Ответов пока нет" : "Все ответы пустые"}>
          {data.answersFrom === "none" ? "Страница анкеты ещё не прислала ни одного ответа." : undefined}
        </EmptyState>
      ) : (
        <div className="application-reader">
          {groups.length > 1 && (
            <SectionIndex rail label="К ответам" items={groups.map((group, index) => ({
              id: `application-section-${index}`, label: group.section, count: group.answers.length,
            }))} />
          )}
          <div className="stack">
            {groups.map((group, index) => (
              <Card key={group.section} id={`application-section-${index}`} title={group.section}>
                <dl className="application-answers">
                  {group.answers.map((answer) => (
                    <div key={answer.key}>
                      <dt>{answer.label}</dt>
                      <dd>{answer.value}</dd>
                    </div>
                  ))}
                </dl>
              </Card>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
