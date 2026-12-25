import { useRef, useState } from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import type { SpenderDetailResponse } from "@agency_hub_core/contracts";
import {
  usePageFanProfile,
  usePageFanProfileVersion,
  usePageFanProfileVersions,
  usePageFanTransactions,
} from "@/screens/fans/data";
import { kernel } from "@/shared/hub";
import { ChainMoney } from "@/screens/fans/frame";
import { ChatPreviewPanel, ChatSkeleton } from "@/screens/fans/parts/ChatPreviewPanel";
import { FanIntelligenceMarkdown } from "@/screens/fans/parts/FanIntelligenceMarkdown";
import { TransactionState } from "@/screens/fans/parts/TransactionsPreviewPanel";
import { Badge, Button, Card, Disclosure, ErrorState, Hint, Pagination, Skeleton, TableSkeleton, cx } from "@agency_hub_core/ui";
import { formatDate, formatDateTime, formatMills, formatSignedMills, transactionTypeLabel } from "@agency_hub_core/look/format";
import { buildFanProfileNavigation } from "@agency_hub_core/ui/fanLinks";
import { TEAM_STATUS, type StatusWord } from "@agency_hub_core/ui/statusWords";
import { pageSubscriptionState, subscriptionWords } from "../fanWords.js";
import { EmptyRow, LIST_LIMIT, ListBody, PastTheEnd } from "../listParts.js";

/** «На других страницах»: the platform's pages the viewer sees, the most money first. */
export function FanOtherPages({ detail, platform, platformUserId, platformName, period, backTo }: {
  detail: { data: SpenderDetailResponse | undefined; isError: boolean; refetch: () => unknown };
  platform: string;
  platformUserId: string;
  platformName: string;
  period: string;
  backTo: string;
}) {
  const others = (detail.data?.pages ?? []).filter((page) => !page.inScope).sort((a, b) => b.creatorNetAmountMills - a.creatorNetAmountMills);
  return (
    <Card title={<Hint content={`Только ${platformName}. Другие площадки — в «Памяти».`}>На других страницах</Hint>}>
      {!detail.data ? (
        detail.isError ? <ErrorState compact onRetry={detail.refetch} /> : <Skeleton width="80%" />
      ) : others.length === 0 ? (
        <p className="fan-sub">На других страницах {platformName} этого фана нет.</p>
      ) : (
        <ul className="fan-rows">
          {others.map((page) => {
            const nav = buildFanProfileNavigation(page.pageLabel, platform, platformUserId, backTo);
            const sub = subscriptionWords(pageSubscriptionState(page));
            return (
              <li key={page.pageLabel}>
                <div className="fan-row">
                  <Link className="ui-quiet-link fan-strong" to={`${nav.to}?${new URLSearchParams({ period })}`} state={nav.state}>{page.pageLabel}</Link>
                  <span className="fan-sub">{page.modelName}</span>
                  <span className="fan-row__sum">{formatMills(page.creatorNetAmountMills)}</span>
                </div>
                <p className="fan-sub">
                  {[sub.first === "—" ? null : sub.first, page.isFollower && page.followerSince ? `Фолловит с ${formatDate(page.followerSince)}` : null].filter(Boolean).join(" · ") || "Не подписан"}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/** «Переписка»: the last 25 messages, read only. */
export function FanChat({ pageLabel, platform, conversationId, waiting, owner }: {
  pageLabel: string;
  platform: string;
  conversationId: string | null;
  /** The fan's own read has not come: «Переписки нет» is not known yet. */
  waiting: boolean;
  owner: boolean;
}) {
  return (
    <Card title={<Hint content="Последние 25 сообщений. Написать отсюда нельзя.">Переписка</Hint>}>
      {waiting ? (
        <ChatSkeleton />
      ) : conversationId ? (
        <ChatPreviewPanel pageLabel={pageLabel} platformConversationId={conversationId} platform={platform} owner={owner} />
      ) : (
        <p className="fan-sub">Переписки с этим фаном в Hub нет.</p>
      )}
    </Card>
  );
}

const CUSTOM_STATE: Readonly<Record<string, StatusWord | null>> = {
  ordered: TEAM_STATUS.customUnpaid,
  paid: TEAM_STATUS.customPaid,
  delivered: TEAM_STATUS.customDelivered,
};

const LINK_REASON: Readonly<Record<string, string>> = {
  same_alias: "то же имя у команды",
  same_username: "тот же ник",
  replaced_account: "новый аккаунт вместо старого",
};

const FACT_KINDS: ReadonlyArray<{ kind: string; title: string }> = [
  { kind: "about", title: "О себе" },
  { kind: "promise", title: "Обещали" },
  { kind: "agreement", title: "Договорились" },
];

/** «Память»: what Hub knows about the person from the chats, on every page. Read only (§8.6). */
export function FanMemory({ pageLabel, platformUserId, platformName }: { pageLabel: string; platformUserId: string; platformName: (platform: string) => string }) {
  const card = useQuery({
    queryKey: ["pageFanCard", pageLabel, platformUserId],
    queryFn: ({ signal }) => kernel.pageFanCard({ params: { pageLabel, platformUserId } as Parameters<typeof kernel.pageFanCard>[0]["params"] }, { signal }),
    meta: { suppressGlobalError: true },
    retry: false,
  });
  const data = card.data;
  const others = data?.accounts.slice(1) ?? [];
  const empty = data && data.facts.length === 0 && data.customs.length === 0 && others.length === 0 && data.suggestions.length === 0;
  return (
    <Card title={<Hint content="Что Hub знает о человеке из переписки, на всех страницах. Менять факты и кастомы можно только в расширении.">Память</Hint>}>
      {!data ? (
        card.isError ? <ErrorState compact onRetry={card.refetch} /> : <><Skeleton width="70%" /><Skeleton width="55%" /></>
      ) : empty ? (
        <p className="fan-sub">Hub пока ничего не знает об этом человеке из переписки.</p>
      ) : (
        <div className="fan-memory-grid">
          {FACT_KINDS.map(({ kind, title }) => {
            const facts = data.facts.filter((fact) => fact.kind === kind);
            if (facts.length === 0) return null;
            return (
              <div key={kind}>
                <h3 className="fan-subtitle">{title}</h3>
                <ul className="fan-memory-list">
                  {facts.map((fact) => (
                    <li key={fact.id}>
                      <p>{fact.text}</p>
                      <p className="fan-sub">
                        {[fact.pageLabel, fact.messageAt ? formatDateTime(fact.messageAt, { yearUnlessCurrent: true }) : null, fact.source === "ai" ? "ИИ" : fact.author].filter(Boolean).join(" · ")}
                      </p>
                      {fact.quote && <p className="fan-quote">{fact.quote.from === "fan" ? "Фан" : "Модель"}: «{fact.quote.text}»</p>}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
          {data.customs.length > 0 && (
            <div>
              <h3 className="fan-subtitle">Кастомы</h3>
              <ul className="fan-memory-list">
                {data.customs.map((custom) => {
                  const word = CUSTOM_STATE[custom.state];
                  return (
                    <li key={custom.id} className="fan-row">
                      <div>
                        <p>{custom.description}</p>
                        <p className="fan-sub">{[custom.pageLabel, custom.priceMills === null ? null : formatMills(custom.priceMills)].filter(Boolean).join(" · ")}</p>
                      </div>
                      {word ? <Badge tone={word.tone}>{word.word}</Badge> : custom.state === "cancelled" ? <Badge tone="off">Отменён</Badge> : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {others.length > 0 && (
            <div>
              <h3 className="fan-subtitle">Другие аккаунты</h3>
              <ul className="fan-memory-list">
                {others.map((account) => (
                  <li key={`${account.platform}:${account.fanRef}`} className="fan-row">
                    <div>
                      <p>{account.displayName ?? (account.username ? `@${account.username}` : account.fanRef)}</p>
                      <p className="fan-sub">{[platformName(account.platform), account.linkedBy ? `Подтвердил ${account.linkedBy}` : null].filter(Boolean).join(" · ")}</p>
                    </div>
                    {account.gone && <Badge>Ушёл</Badge>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {data.suggestions.length > 0 && (
            <div>
              <h3 className="fan-subtitle">Похоже, это тот же человек</h3>
              <ul className="fan-memory-list">
                {data.suggestions.map((suggestion) => (
                  <li key={`${suggestion.platform}:${suggestion.fanRef}`}>
                    <p>{suggestion.displayName ?? (suggestion.username ? `@${suggestion.username}` : suggestion.fanRef)}</p>
                    <p className="fan-sub">
                      {[platformName(suggestion.platform), LINK_REASON[suggestion.reason] ?? null, `общее: ${suggestion.shared}`].filter(Boolean).join(" · ")}
                    </p>
                  </li>
                ))}
              </ul>
              <p className="fan-sub">Решает чаттер в расширении.</p>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

/** «Досье (ИИ)»: folded, the summary a chatter saved from the extension; its versions (§8.7). */
export function FanDossier({ pageLabel, platformUserId }: { pageLabel: string; platformUserId: string }) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const latest = usePageFanProfile(pageLabel, platformUserId);
  const versions = usePageFanProfileVersions(pageLabel, platformUserId, { enabled: historyOpen });
  const chosen = usePageFanProfileVersion(pageLabel, platformUserId, selected, { enabled: selected !== null });
  const latestProfile = latest.data?.profile ?? null;
  const viewingOld = selected !== null;
  const shown = viewingOld ? chosen.data ?? null : latestProfile;
  const shownQuery = viewingOld ? chosen : latest;

  return (
    <Card padding="none">
      <Disclosure
        className="fan-dossier-fold"
        lazy
        summary="Досье (ИИ)"
        hint={latestProfile ? `Версия ${latestProfile.version} · ${formatDateTime(latestProfile.createdAt, { yearUnlessCurrent: true })}` : latest.isLoading ? undefined : "нет"}
        onOpenChange={(open) => { if (!open) setSelected(null); }}
      >
        <div className="fan-dossier">
          <p className="fan-sub">Полное саммари ИИ, которое чаттер сохранил из расширения.</p>
          {viewingOld && (
            <div className="fan-row">
              <Badge>Версия {selected}{shown && latestProfile?.version === selected ? " · текущая" : ""}</Badge>
              <Button size="sm" variant="ghost" onClick={() => setSelected(null)}>К последней версии</Button>
            </div>
          )}
          {shownQuery.isLoading ? (
            <><Skeleton width="90%" /><Skeleton width="70%" /></>
          ) : shownQuery.isError && !shown ? (
            viewingOld ? <p className="fan-sub">Не удалось загрузить выбранную версию.</p> : <ErrorState compact onRetry={shownQuery.refetch} />
          ) : shown ? (
            <FanIntelligenceMarkdown body={shown.body} />
          ) : (
            <p className="fan-sub">Досье пока нет. Оно появится, когда чаттер сохранит полное саммари в расширении.</p>
          )}
          <Disclosure lazy summary="История версий" open={historyOpen} onOpenChange={setHistoryOpen}>
            {versions.isLoading ? <p className="fan-sub">Загружаем версии…</p>
              : versions.isError ? <ErrorState compact onRetry={versions.refetch} />
              : (versions.data?.items.length ?? 0) === 0 ? <p className="fan-sub">Сохранённых версий пока нет.</p>
              : (
                <ul className="fan-versions">
                  {versions.data!.items.map((item) => (
                    <li key={item.version}>
                      <button type="button" aria-pressed={selected === item.version} onClick={() => setSelected(item.version)}>
                        <span>Версия {item.version}{item.isCurrent && <span className="ui-secondary"> · текущая</span>}</span>
                        <span className="fan-sub">{formatDateTime(item.createdAt, { yearUnlessCurrent: true })}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
          </Disclosure>
        </div>
      </Disclosure>
    </Card>
  );
}

/** «История операций»: every operation of the fan on this page, all time (§8.8). */
export function FanOperations({ pageLabel, platformUserId, offset, onOffset }: {
  pageLabel: string;
  platformUserId: string;
  offset: number;
  onOffset: (offset: number) => void;
}) {
  const query = usePageFanTransactions(pageLabel, platformUserId, { limit: LIST_LIMIT, offset });
  const data = query.data;
  const card = useRef<HTMLDivElement>(null);
  return (
    <div ref={card} className="fan-history">
      <Card
        title={<>История операций {data && <span className="fan-count">{data.total}</span>}</>}
        description={`Все операции фана на ${pageLabel}, за всё время.`}
        padding="none"
        footer={data && data.total > 0
          ? <Pagination offset={offset} limit={LIST_LIMIT} total={data.total} onPageChange={(next) => { onOffset(next); card.current?.scrollIntoView(); }} />
          : undefined}
      >
        {!data ? (
          query.isError ? <ErrorState compact onRetry={query.refetch} /> : <TableSkeleton rows={5} columns={5} />
        ) : (
          <div className="ui-table-wrap">
            <table className={cx("ui-table fan-table", query.isPlaceholderData && "ui-table--refreshing")}>
              <thead>
                <tr>
                  <th scope="col">Когда</th>
                  <th scope="col">Вид дохода</th>
                  <th scope="col">Статус</th>
                  <th scope="col" className="ui-table__num">До комиссии</th>
                  <th scope="col" className="ui-table__num">После комиссии</th>
                </tr>
              </thead>
              <ListBody waiting={query.isPlaceholderData}>
                {data.items.length === 0 && (offset > 0
                  ? <PastTheEnd colSpan={5} onBack={() => onOffset(0)} />
                  : <EmptyRow colSpan={5} title="Операций пока нет." />)}
                {data.items.map((tx) => (
                  <tr key={tx.transactionId}>
                    <td>{formatDateTime(tx.occurredAt, { yearUnlessCurrent: true })}</td>
                    <td>{transactionTypeLabel(tx.canonicalType)}</td>
                    <td><TransactionState state={tx.transactionState} /></td>
                    <td className="ui-table__num ui-table__muted">{formatMills(tx.amountMills)}</td>
                    <td className="ui-table__num">
                      {tx.netAmountMills > 0
                        ? <ChainMoney pageLabel={pageLabel} transactionRef={tx.transactionId}>{formatMills(tx.netAmountMills)}</ChainMoney>
                        : tx.netAmountMills < 0 ? formatSignedMills(tx.netAmountMills) : formatMills(tx.netAmountMills)}
                    </td>
                  </tr>
                ))}
              </ListBody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
