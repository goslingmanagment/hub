import { useEffect, type ReactNode } from "react";
import { Link } from "react-router";
import { Copy, RotateCw } from "lucide-react";
import type {
  ReversalDeductionEvent,
  TeamLedgerPayoutPersonResponse,
  TeamLedgerPayoutPrepareResponse,
  TeamLedgerPayoutSaleBlocker,
} from "@agency_hub_core/contracts";
import { moscowToday } from "@agency_hub_core/look/moscow";
import { Button, Money, Notice, Skeleton, Table, Tooltip, type Column } from "@agency_hub_core/ui";
import { formatDay, formatDayRange } from "@agency_hub_core/look/format";
import { ChargebackDecisionList } from "@/shared/chargebacks/ChargebackDecisionCard";
import { copyAndSay } from "@/shared/copy";
import { useOwnerCard } from "@/shared/ownerCard";
import { PeopleMessageSend, usePeopleMessageRecipient } from "@/shared/peopleMessages";
import { buildPayoutBriefModel, saleQuestionMatchHint, workboardPath } from "./briefModel";
import type { usePayoutPrepare } from "./ledger";

/**
 * «Выплата» in a person's panel: the payout calculation the ledger gives (L5 `payout prepare`) — its lines, each a
 * week of a tab with its formula, a remainder of a day, a chargeback clawback/restore line, the old debt or a manual
 * posting with its reason; the total to pay; what to look at before paying (ledger's flags, Hub's live chargeback
 * blockers with inline owner decisions, AND Hub's open sale questions/disputes, shown even when the person's balance
 * is zero); and the person's message ready to copy with the suggested transfer in place of the ledger's placeholder.
 * Nothing is recorded or sent from here: the owner transfers, then sends the text himself.
 * Until the ledger has answered, what its rows in this tab know stands here, said to be so and without a single button;
 * while it is asked again, the text can be neither copied nor sent.
 */

type Line = TeamLedgerPayoutPrepareResponse["lines"][number];
type Flag = TeamLedgerPayoutPrepareResponse["flags"][number];
type Adjustment = TeamLedgerPayoutPersonResponse["adjustments"][number];

/** What a line is about, in one word: the tab's model, else the kind. */
const KIND_WORD: Record<string, string> = {
  opening: "старый долг",
  other: "поправка",
  unsplit: "прочее",
  rounding: "округление",
  deduction: "вычет",
  restore: "возврат вычета",
};

/** The memo of a manual posting: the adjustment of the line's day with its sum (to the cent). */
function memoOf(line: Line, adjustments: readonly Adjustment[]): string | null {
  if (line.kind !== "other" || line.from === null) return null;
  const found = adjustments.find((one) => one.date === line.from && Math.abs(one.amountMills - line.shownMills) < 10 && one.memo.trim() !== "");
  return found?.memo.trim() ?? null;
}

function PayoutFlags({ blockers, notes }: { blockers: readonly Flag[]; notes: readonly Flag[] }) {
  return (
    <>
      {blockers.length > 0 && (
        <Notice tone="warning" title={blockers.length === 1 ? "Перед выплатой разобраться" : `Перед выплатой разобраться: ${blockers.length}`}>
          <ul className="payouts-flags">
            {blockers.map((flag, index) => <li key={`${flag.kind}-${index}`}>{flag.text}</li>)}
          </ul>
        </Notice>
      )}
      {notes.length > 0 && (
        <ul className="payouts-flags payouts-flags--quiet" aria-label="Посмотреть перед выплатой">
          {notes.map((flag, index) => <li key={`${flag.kind}-${index}`}>{flag.text}</li>)}
        </ul>
      )}
    </>
  );
}

function PayoutChargebacks({
  blockers,
  syncPending,
  refreshing,
  onRefresh,
  onDecided,
}: {
  blockers: readonly ReversalDeductionEvent[];
  syncPending: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onDecided: () => void;
}) {
  if (blockers.length === 0 && !syncPending) return null;
  return (
    <section className="payouts-block">
      <h3 className="payouts-block__title">Чарджбэки перед выплатой</h3>
      {syncPending && (
        <Notice tone="warning" title="Синхронизация вычета с учётом…">
          <div className="payouts-sync">
            <span>Решение уже сохранено в Hub, ждём пересчёта суммы в ledger (обычно 1–2 секунды). Копирование сообщения временно заблокировано.</span>
            <Button size="sm" variant="ghost" icon={RotateCw} loading={refreshing} onClick={onRefresh}>
              Обновить
            </Button>
          </div>
        </Notice>
      )}
      {blockers.length > 0 && (
        <ChargebackDecisionList events={blockers} compact onDecided={onDecided} />
      )}
    </section>
  );
}

function PayoutSaleQuestions({
  questions,
  coverageNote,
}: {
  questions: readonly TeamLedgerPayoutSaleBlocker[];
  coverageNote: string | null;
}) {
  if (questions.length === 0 && coverageNote === null) return null;
  return (
    <section className="payouts-block">
      <h3 className="payouts-block__title">Открытые вопросы по его продажам</h3>
      {questions.length > 0 && (
        <Notice
          tone="warning"
          title={questions.length === 1 ? "1 открытый вопрос" : `Открытых вопросов: ${questions.length}`}
        >
          <ul className="payouts-questions">
            {questions.map((item) => {
              const day = formatDay(moscowToday(new Date(item.occurredAt ?? item.askedAt)));
              const hint = saleQuestionMatchHint(item.match);
              return (
                <li key={item.id} className="payouts-question">
                  <div className="payouts-question__head">
                    <span className="payouts-question__meta">
                      {item.pageLabel ?? "без страницы"}
                      {item.netMills !== null && <> · <Money mills={item.netMills} /></>}
                      {" · "}{day}
                      {item.who !== null && <> · {item.who}</>}
                      {" · "}{item.askedOf === "owner" ? "ждёт владельца" : "решают чаттеры"}
                      {hint !== undefined && <> · {hint}</>}
                    </span>
                    <Link to={workboardPath(item.link)} className="payouts-question__link">Открыть</Link>
                  </div>
                  <span className="payouts-question__text">{item.text}</span>
                </li>
              );
            })}
          </ul>
        </Notice>
      )}
      {coverageNote !== null && <p className="payouts-note">{coverageNote}</p>}
    </section>
  );
}

export function PayoutBrief({ prepare, slug, name, owed, adjustments, owedDays }: {
  prepare: ReturnType<typeof usePayoutPrepare>;
  slug: string;
  name: string;
  /** The ledger's list owes them something: where to transfer it is asked for together with the calculation. */
  owed: boolean;
  /** The period's manual postings with their memo (the person read), to name a «поправка» line. */
  adjustments: readonly Adjustment[];
  /** What is owed day by day, out of the rows: it stands until the calculation, and in its place when there is none. */
  owedDays: ReactNode;
}) {
  const brief = prepare.data;
  const card = useOwnerCard(slug, owed || (brief !== undefined && brief.nothing === null && brief.amountMills > 0));
  // To whom the text can be sent is asked for beside the calculation too.
  usePeopleMessageRecipient("payout.text", { person: slug }, owed);
  const syncPending = brief?.chargebacks !== undefined && brief.chargebacks.ledgerRev < brief.chargebacks.hubRev;

  // Brief bounded auto-refresh only when a fresh decision is still propagating to Ledger.
  useEffect(() => {
    if (!syncPending) return;
    let attempts = 0;
    const timer = window.setInterval(() => {
      attempts += 1;
      void prepare.refetch();
      if (attempts >= 6) window.clearInterval(timer);
    }, 2_500);
    return () => window.clearInterval(timer);
  }, [syncPending, prepare.refetch]);

  if (prepare.isLoading) {
    return (
      <section className="payouts-block">
        <h3 className="payouts-block__title">Выплата</h3>
        <p className="payouts-note" role="status">Ledger считает выплату. Пока здесь копия его данных в Hub.</p>
        {owedDays}
        {owed && <PayoutTo card={card} />}
      </section>
    );
  }
  // No payout tab in the ledger (404) or the ledger did not answer: the panel's numbers above still stand.
  if (prepare.isError || brief === undefined) {
    return owedDays === null ? null : (
      <section className="payouts-block">
        <h3 className="payouts-block__title">Не выплачено</h3>
        {owedDays}
      </section>
    );
  }

  const model = buildPayoutBriefModel(brief);
  const columns: Column<Line>[] = [
    { key: "what", header: "Что", nowrap: true, cell: (line) => line.model ?? KIND_WORD[line.kind] ?? line.kind, footer: <span className="payouts-total">К выплате</span> },
    {
      key: "how",
      header: "Расчёт",
      grow: true,
      cell: (line) => {
        const memo = memoOf(line, adjustments);
        return <span className="payouts-line">{line.text}{memo && <span className="payouts-sub">{memo}</span>}</span>;
      },
    },
    { key: "sum", header: "Сумма", numeric: true, nowrap: true, cell: (line) => <Money mills={line.shownMills} />, footer: <Money mills={brief.amountMills} strong /> },
  ];

  const handleDecided = () => {
    void prepare.refetch();
  };

  if (model.isZero) {
    return (
      <>
        <section className="payouts-block">
          <h3 className="payouts-block__title">Выплата</h3>
          <p className="payouts-note">{model.nothingText}</p>
          {brief.lines.length > 0 && (
            <Table label={`Расчёт выплаты ${name}`} columns={columns} rows={brief.lines} rowKey={(line) => `${line.kind}-${line.model ?? ""}-${line.from ?? ""}-${line.text}`} dense stickyHeader={false} fit={false} />
          )}
          <PayoutFlags blockers={model.blockers} notes={model.notes} />
        </section>
        {model.showChargebacksBlock && (
          <PayoutChargebacks
            blockers={model.chargebackBlockers}
            syncPending={model.chargebackSyncPending}
            refreshing={prepare.isFetching}
            onRefresh={() => void prepare.refetch()}
            onDecided={handleDecided}
          />
        )}
        {model.showSaleQuestionsBlock && (
          <PayoutSaleQuestions questions={model.saleQuestions} coverageNote={model.coverageNote} />
        )}
      </>
    );
  }

  return (
    <>
      <section className="payouts-block">
        <h3 className="payouts-block__title">Выплата</h3>
        {brief.lines.length > 0 && (
          <Table label={`Расчёт выплаты ${name}`} columns={columns} rows={brief.lines} rowKey={(line) => `${line.kind}-${line.model ?? ""}-${line.from ?? ""}-${line.text}`} dense stickyHeader={false} fit={false} />
        )}
        <div className="payouts-transfer">
          <span className="payouts-transfer__label">Перевести</span>
          <span className="payouts-transfer__value">
            {brief.suggestion ? <Money mills={brief.suggestion.transferMills} strong /> : <Money mills={brief.amountMills} strong />}
          </span>
          <span className="payouts-sub">
            по ledger <Money mills={brief.amountMills} />
            {brief.period && <> · {brief.period.from === brief.period.to ? formatDay(brief.period.from) : formatDayRange(brief.period.from, brief.period.to)}</>}
          </span>
          {brief.suggestion && brief.suggestion.aboveTableMills !== 0 && <span className="payouts-sub">{brief.suggestion.note}</span>}
        </div>
        <PayoutTo card={card} />
        <PayoutFlags blockers={model.blockers} notes={model.notes} />
        {model.showChargebacksBlock && (
          <PayoutChargebacks
            blockers={model.chargebackBlockers}
            syncPending={model.chargebackSyncPending}
            refreshing={prepare.isFetching}
            onRefresh={() => void prepare.refetch()}
            onDecided={handleDecided}
          />
        )}
        {model.message !== null && (
          <>
            <pre className="payouts-message">{model.message}</pre>
            <div className="payouts-message__actions">
              <Tooltip
                content={
                  model.copyLocked
                    ? "Синхронизация вычета с учётом… подождите пару секунд"
                    : model.hasBlockers
                      ? "Есть что разобрать до выплаты; текст после перевода, с фактической суммой"
                      : "Текст человеку после перевода: сумма предложенная, поправьте, если перевели другую"
                }
                align="start"
              >
                <Button
                  variant={model.hasBlockers ? "secondary" : "primary"}
                  icon={Copy}
                  disabled={model.copyLocked || prepare.isFetching}
                  onClick={() => void copyAndSay(model.message!, `Скопировано: сообщение ${name}`)}
                >
                  {model.copyLocked ? "Синхронизация…" : "Скопировать"}
                </Button>
              </Tooltip>
              {/* Сообщения людям: only while the owner turned the payout text on and the bot is set. A text with a
                  chargeback line names a fan: nothing about a fan goes into a personal message, so it is copied by
                  hand only. */}
              {!model.copyLocked && !brief.lines.some((line) => line.kind === "deduction" || line.kind === "restore") && (
                <PeopleMessageSend kind="payout.text" who={{ person: slug }} text={model.message} off={prepare.isFetching} />
              )}
            </div>
          </>
        )}
      </section>
      {model.showSaleQuestionsBlock && (
        <PayoutSaleQuestions questions={model.saleQuestions} coverageNote={model.coverageNote} />
      )}
    </>
  );
}

/**
 * Where to transfer, as the person wrote it on «Начало» (the people registry,
 * the owner's card): the ledger's code of a person is the registry's. Its line
 * stands while the card is on its way; nothing when the registry has no such
 * person or did not answer.
 */
function PayoutTo({ card }: { card: ReturnType<typeof useOwnerCard> }) {
  if (card.data === undefined && !card.isPending) return null;
  const details = card.data?.payoutDetails;
  return (
    <div className="payouts-transfer">
      <span className="payouts-transfer__label">Куда</span>
      {card.data === undefined ? <span className="payouts-to"><Skeleton width={180} style={{ margin: "4px 0" }} /></span> : details
        ? <span className="payouts-to">{details.text}</span>
        : <span className="payouts-sub">Человек не написал в Hub, куда платить: спросите в личных сообщениях.</span>}
    </div>
  );
}
