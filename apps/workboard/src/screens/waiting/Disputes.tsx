import { useState, type KeyboardEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { personNameForms, type OffPlatformPendingResponse, type SaleDisputeResponse, type ShiftReportLineFacts } from "@agency_hub_core/contracts";
import { Badge, Button, ErrorState, Fan, Modal, Money, Notice, PageLabel, Select, Skeleton, TextInput, toast } from "@agency_hub_core/ui";
import { formatDateTime, formatDay, formatMills } from "@agency_hub_core/ui/format";
import { ruPlural } from "@agency_hub_core/ui/plural";
import { KernelApiError, hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { kernel, writeFailed } from "@/shared/hub";
import { PasswordWayIn } from "@/shared/PasswordWayIn";
import { useMoneyOff } from "@/shared/rows/useBuilt";
import { ChainMoney } from "@/shared/saleChain";
import { useMe } from "@/shared/useMe";
import { dropMatters } from "./answered";
import { disputeSettled, splitOf, splitPreview, type Outcome } from "./dispute-rules";

/**
 * «Ждут вас» of the owner, package G: the dispute of a sale (both statements,
 * the facts the rule read, the four answers and what each gives), a report's
 * «мимо площадки» (confirm on a page, or reject), and the decisions carried
 * over from the ledger that wait to be tied to their sale. Each opens from its
 * line; each answer is one press, with an optional line of why kept beside the
 * decision. The sales nobody claimed wait for no one (owner, 2026-11-26: a
 * chatter's «моё» counts at once): their list opens from «Продажи → Ничьи».
 */

const KIND_WORDS: Readonly<Record<string, string>> = {
  message_purchase: "PPV",
  post_purchase: "пост",
  tip: "чаевые",
  stream_tip: "чаевые",
  subscription: "подписка",
};
const kindWord = (kind: string) => KIND_WORDS[kind] ?? kind;
const plural = (count: number, one: string, few: string, many: string) => `${count} ${ruPlural(count, one, few, many)}`;

function useDone(onClose: () => void) {
  const queryClient = useQueryClient();
  return (answered: Parameters<typeof dropMatters>[1]) => {
    dropMatters(queryClient, answered);
    void queryClient.invalidateQueries({ queryKey: ["matters"] });
    void queryClient.invalidateQueries({ queryKey: ["sale-claims"] });
    onClose();
  };
}

/** The facts the rule read of the sale, in words (the same facts the person's «почему» shows). */
function FactsList({ facts }: { facts: ShiftReportLineFacts }) {
  const items: string[] = [];
  if (facts.ppv !== null) {
    if (facts.ppv.senderName !== null) items.push(`PPV отправил ${facts.ppv.senderName}${facts.ppv.sentAt ? ` ${formatDateTime(facts.ppv.sentAt)}` : ""}`);
    else if (facts.ppv.withoutAuthor) items.push("PPV отправлен без автора: с телефона или рассылкой");
    else items.push("сообщение с этим PPV в Hub не найдено");
  }
  if (facts.holders !== null) {
    items.push(facts.holders.length === 0
      ? "страницу держала только смена заявителя"
      : `страницу держали ${facts.holders.map((one) => `${one.name}${one.slotRunning === true ? " (шёл его слот)" : one.slotRunning === false ? " (не его слот)" : ""}`).join(", ")}`);
  }
  if (facts.ownSlotRunning !== null) items.push(facts.ownSlotRunning ? "слот заявителя в это время шёл" : "слот заявителя в это время не шёл");
  items.push(facts.lastWriter === null
    ? "за 60 дней фану никто не писал из расширения"
    : `последним фану писал ${facts.lastWriter.name} ${formatDateTime(facts.lastWriter.at)}${facts.lastWriter.within48h ? "" : ", больше 48 часов назад"}`);
  if (facts.writers.length > 1) items.push(`писали за 48 часов: ${facts.writers.map((writer) => `${writer.name} ${writer.messages}`).join(", ")}`);
  for (const other of facts.otherReports) items.push(`в отчёте: ${other.name}, ${formatDay(other.reportDate)}`);
  if (facts.pot !== null) items.push("по правилу это общак страницы");
  if (facts.renewalOf !== null) items.push(`автопродление: такое же списание было ${formatDateTime(facts.renewalOf)}`);
  return <ul className="wt-facts">{items.map((item) => <li key={item}>{item}</li>)}</ul>;
}

function SaleLine({ sale }: { sale: NonNullable<SaleDisputeResponse["sale"]> }) {
  return (
    <div className="wt-sale">
      <PageLabel label={sale.pageLabel} />
      <Fan name={sale.fan.name} username={sale.fan.username} fanRef={sale.fan.fanRef ?? ""} showLogin />
      <span className="wt-sale__kind">{kindWord(sale.kind)}</span>
      <span className="wt-sale__when">{formatDateTime(sale.occurredAt)}</span>
      <span className="wt-sale__money"><ChainMoney saleId={sale.transactionId}><Money mills={sale.netMills} strong /></ChainMoney></span>
    </div>
  );
}

/** The owner's dispute of a sale: both statements, the facts, the four answers with what each gives. */
export function DisputeModal({ transactionId, claimId, onClose }: { transactionId: number | null; claimId: number | null; onClose: () => void }) {
  const done = useDone(onClose);
  const { narrow } = useMe();
  const read = useQuery({
    queryKey: ["sale-claims", "dispute", transactionId, claimId],
    queryFn: ({ signal }) => (transactionId !== null
      ? kernel.saleDispute({ params: { transactionId } }, { signal })
      : kernel.saleDisputeOfClaim({ params: { claimId: claimId! } }, { signal })),
  });
  const [why, setWhy] = useState("");
  /**
   * The sides changed under the window (409 `sides_changed`): said above the split until the next decision is pressed
   * (the window reads the new sides meanwhile), and the split typed against the old sides is cleared at once.
   */
  const [sidesChanged, setSidesChanged] = useState(false);
  const [splitReset, setSplitReset] = useState(0);
  const decide = useMutation({
    // The window says its own refusals; any other failure, the common words (one toast, never two).
    meta: { suppressGlobalError: true },
    // A button names its people (`shares`) and the sides the window showed: the server gives the sale to them, or answers
    // 409 `sides_changed` when the sides are no longer those — the window reads again.
    mutationFn: (one: SaleDisputeResponse["outcomes"][number]) => {
      // The decision the window shows (null — none; a pot offer's answered one has no id and no buttons).
      const shown = read.data?.decision === null ? null : read.data?.decision?.decisionId;
      return kernel.saleDisputeDecide({
        body: {
          ...(transactionId !== null ? { transactionId } : { claimId: claimId! }), outcome: one.outcome, note: why.trim() === "" ? null : why.trim(),
          ...(one.shares.length > 0 ? { shares: one.shares } : {}),
          seenSides: (read.data?.parties ?? []).map((party) => party.userId),
          // Every answer is about the decision the window shows, or about none: another standing now is 409, the window reads again.
          ...(shown !== undefined ? { expectedDecisionId: shown } : {}),
        },
      });
    },
    // A new press is made on the sides the window shows now: the old warning has said its word.
    onMutate: () => setSidesChanged(false),
    onError: (error) => {
      const body = error instanceof KernelApiError ? error.body as { reason?: unknown; message?: unknown } | null : null;
      if (body?.reason === "sides_changed") {
        setSidesChanged(true);
        setSplitReset((one) => one + 1);
        toast.error("Пока вы смотрели, стороны спора изменились: окно обновлено");
        void read.refetch();
      } else if (body?.reason === "decision_exists" || body?.reason === "not_active" || body?.reason === "claim_closed") {
        toast.error("Пока вы смотрели, решение по продаже изменилось: окно обновлено");
        void read.refetch();
      } else if (hubErrorStatus(error) === 409 && typeof body?.message === "string" && /[а-яё]/iu.test(body.message)) {
        // Any other refusal of the moment (Gengar holds the dispute) says itself in Hub's own words.
        toast.error(body.message);
        void read.refetch();
      } else {
        writeFailed(error);
      }
    },
    onSuccess: (answer) => {
      setSidesChanged(false);
      toast.success(answer.versions.length > 0
        ? `Решение записано: ${plural(answer.versions.length, "отчёт получил", "отчёта получили", "отчётов получили")} новую версию`
        : "Решение записано");
      const saleId = transactionId ?? read.data?.sale?.transactionId ?? null;
      done(({ kind, evidence, object }) => (kind === "sale.dispute" || kind === "sale.pot_offer")
        && ((saleId !== null && evidence.transactionId === saleId) || (claimId !== null && object?.id === String(claimId))));
    },
  });
  // A decision is given once: recorded, its buttons stay off for as long as the window takes to close.
  const off = useMoneyOff() || decide.isPending || decide.isSuccess;
  const data = read.data;
  const nameOf = (userId: number) => data?.parties.find((one) => one.userId === userId)?.name ?? "";
  // The case is open while a question of it waits (a dispute or an appeal over a chatters' move or Gengar's verdict that
  // stands) or nothing decides it yet (a sale given to the pot waits with no claim): the decision's presses stay then.
  const settled = data !== undefined && disputeSettled(data);
  // An appeal over Gengar's decision: «Как решил Генгар: 70/30» confirms it, the same shares as the decider's own word.
  const gengar = data === undefined ? null : gengarOutcomeOf(data, nameOf);
  // A side's «Не согласен» to Gengar's decision brought the window: an appeal, no dispute of two words.
  const appeal = data?.claims.some((claim) => claim.escalatedWhy === "appeal") === true;
  return (
    <Modal title={data?.potOffer ? "Продажа в общак" : appeal ? "Апелляция на решение Генгара" : "Спор о продаже"} size="wide" onClose={onClose}>
      {read.isPending && <div className="wt-modal"><Skeleton width="70%" /><Skeleton width="90%" /><Skeleton width="60%" /></div>}
      {read.isError && <ErrorState compact onRetry={() => void read.refetch()} retrying={read.isFetching}>Спор не пришёл.</ErrorState>}
      {data && (
        <div className="wt-modal">
          {data.sale
            ? <SaleLine sale={data.sale} />
            : <Notice tone="warning" title="Продажа не привязана">Вопрос перенесён из ledger, и по его тексту продажа не нашлась.</Notice>}
          {data.claims[0]?.question && <p className="wt-question">{data.claims[0].question}</p>}
          {data.home && (
            <p className="wt-home">
              <span className="wt-home__label">По правилу сейчас:</span> {data.home.words}
              {data.home.shares.length > 0 && <> ({data.home.shares.map((share) => `${share.name} ${formatMills(share.mills)}`).join(", ")})</>}
            </p>
          )}
          {data.parties.length > 0 && (
            <div className="wt-parties">
              {data.parties.map((party, index) => (
                <section key={party.userId} className="wt-party" aria-label={party.name}>
                  <h3 className="wt-party__name">{index < 2 && data.parties.length === 2 && <i className={`wt-side-dot is-${index === 0 ? "a" : "b"}`} aria-hidden="true" />}{party.name}</h3>
                  <ul className="wt-party__says">{party.says.map((line) => <li key={line}>{line}</li>)}</ul>
                  <p className="wt-party__counted">
                    {party.countedMills === null ? "в сданном отчёте этой продажи нет"
                      : (party.claimedMills ?? 0) > 0 ? <>в сданном отчёте: спорно, ждёт решения: <Money mills={party.claimedMills!} /></>
                        : <>в сданном отчёте: <Money mills={party.countedMills} /></>}
                  </p>
                </section>
              ))}
            </div>
          )}
          {data.cards.length > 0 && (
            <Notice tone="warning" title="Генгар предлагал иначе">
              {data.cards.map((card) => <p key={`${card.words}:${card.why}`}>«{card.words}»: {card.why}</p>)}
            </Notice>
          )}
          {data.facts && (
            <section className="wt-modal__block" aria-label="Факты">
              <h3 className="wt-modal__title">Факты</h3>
              <FactsList facts={data.facts} />
            </section>
          )}
          {settled ? (
            <Notice tone="success" title={`Решено ${formatDateTime(data.decision!.decidedAt)}${data.decision!.by ? `: ${data.decision!.by}` : ""}`}>
              {data.decision!.note ?? "без пояснения"}
            </Notice>
          ) : (
            <section className="wt-modal__block" aria-label="Решение">
              {data.decision !== null && (
                // What the shares stand on now, while the dispute over it waits for this decision.
                <Notice tone="info" title={`Сейчас доли распределены по решению ${formatDateTime(data.decision.decidedAt)}${data.decision.by ? `: ${data.decision.by}` : ""}`}>
                  {data.decision.note ?? "без пояснения"}
                </Notice>
              )}
              <h3 className="wt-modal__title">Ваше решение</h3>
              {/* Deciding moves the sale from one colleague to another: Hub takes it only with the password. */}
              {narrow ? <PasswordWayIn text="Чтобы решить спор, войдите на сайте с паролем." /> : (
                <>
                  <TextInput value={why} onChange={(event) => setWhy(event.target.value)} maxLength={1000} placeholder="Почему так: одной строкой, по желанию" aria-label="Почему так" />
                  <div className="wt-outcomes">
                    {gengar !== null && (
                      <Button size="md" variant="secondary" loading={decide.isPending && decide.variables?.key === gengar.key} disabled={off}
                        onClick={() => decide.mutate(gengar)} className="wt-outcome">
                        <span className="wt-outcome__label">{gengar.label}</span>
                        <span className="wt-outcome__gives">{gengar.gives.map((give) => `${nameOf(give.userId)} ${formatMills(give.mills)}`).join(" · ")}</span>
                      </Button>
                    )}
                    {data.outcomes.map((one) => (
                      <Button
                        key={one.key || one.outcome}
                        size="md"
                        variant={one.outcome === "nobody" || one.outcome === "dismiss" ? "ghost" : "secondary"}
                        loading={decide.isPending && decide.variables === one}
                        disabled={off}
                        onClick={() => decide.mutate(one)}
                        className="wt-outcome"
                      >
                        <span className="wt-outcome__label">{one.label}</span>
                        {one.gives.length > 0 && one.outcome !== "nobody" && (
                          <span className="wt-outcome__gives">{one.gives.map((give) => `${nameOf(give.userId)} ${formatMills(give.mills)}`).join(" · ")}</span>
                        )}
                      </Button>
                    ))}
                  </div>
                  {sidesChanged && (
                    // Above the split, never inside it: it stays whatever the sides are now (three of them too).
                    <div className="wt-warn" role="alert">Стороны спора изменились. Проверьте участников и выберите доли заново.</div>
                  )}
                  {data.sale !== null && data.parties.length === 2 && data.outcomes.some((one) => one.outcome === "split") && (
                    <SplitCard key={splitReset} data={data} pending={off} pendingKey={decide.isPending ? decide.variables?.key ?? null : null}
                      onDecide={(one) => decide.mutate(one)} />
                  )}
                  <p className="wt-modal__hint">
                    {data.home?.kind === "before_rule"
                      ? "Продажа раньше 2 нояб., до правила: решение запишется для истории, но чья она и отчёты не изменятся."
                      : <>
                        {"Решение встанет выше правила. "}
                        {data.reports.length > 0
                          ? `Новую версию с вашим решением получат отчёты, сданные в системе (сдавать заново не нужно): ${data.reports.map((one) => `${one.name} за ${formatDay(one.reportDate)}`).join(", ")} `
                          : "Отчётов, сданных в системе, с этой продажей нет. "}
                        {"Отчёт постом в «Отчётности» никто не пересчитает: решение возьмёт следующий отчёт."}
                      </>}
                  </p>
                </>
              )}
            </section>
          )}
        </div>
      )}
    </Modal>
  );
}

/**
 * «Как решил Генгар»: over Gengar's decision that stands (an appeal of it waits), the decider's own decision with the same
 * shares, «Как решил Генгар: 70/30» in the order of the window's sides (one holder: «…: Аня целиком»). A share is matched
 * to its side by person: Gengar may have named another login of the side's person, the press names the side's own login
 * (the one the window's sides carry, so Hub never refuses it as `sides_changed`). Null — no decision of Gengar's stands,
 * or it names someone who is not a side.
 */
function gengarOutcomeOf(data: SaleDisputeResponse, nameOf: (userId: number) => string): SaleDisputeResponse["outcomes"][number] | null {
  const decision = data.decision;
  if (decision?.line !== 2 || (decision.shares ?? []).length === 0 || data.sale === null || disputeSettled(data)) return null;
  const sideOf = (share: { userId: number; personId?: number | null | undefined }) => data.parties.findIndex((party) =>
    party.userId === share.userId || (share.personId != null && party.personId === share.personId));
  const bySide = new Map<number, number>();
  for (const share of decision.shares ?? []) {
    const side = sideOf(share);
    if (side < 0) return null;
    bySide.set(side, (bySide.get(side) ?? 0) + share.percent);
  }
  const shares = [...bySide].sort(([a], [b]) => a - b).map(([side, percent]) => ({ userId: data.parties[side]!.userId, percent }));
  const gives = splitPreview(data.sale.netMills, shares);
  if (shares.length === 1) {
    return { outcome: "give", key: "gengar", label: `Как решил Генгар: ${nameOf(shares[0]!.userId)} целиком`, gives, shares: [{ userId: shares[0]!.userId, percent: 100 }] };
  }
  return { outcome: "split", key: "gengar", label: `Как решил Генгар: ${shares.map((share) => share.percent).join("/")}`, gives, shares };
}

/**
 * The owner's own split of two sides: presets, a field for each side (the typed one is bound to its person, never to a
 * position: sides that change clear it), a slider (±1 by the arrows, ±10 by PageUp and PageDown), each side's money live
 * and the press that names both. A sale before the rule's first day is written for the record only: the window says so.
 */
function SplitCard({ data, pending, pendingKey, onDecide }: {
  data: SaleDisputeResponse; pending: boolean; pendingKey: string | null; onDecide: (one: Outcome) => void;
}) {
  const [a, b] = [data.parties[0]!, data.parties[1]!];
  const sig = data.parties.map((one) => one.userId).join(",");
  const [typed, setTyped] = useState<{ sig: string; editedUserId: number; raw: string }>({ sig, editedUserId: a.userId, raw: "" });
  // Sides other than the ones typed against: the field is empty again (no effect, read as it is rendered).
  const input = typed.sig === sig ? typed : { sig, editedUserId: a.userId, raw: "" };
  const { first, error } = splitOf(data, input);
  const ok = first !== null;
  const gives = ok ? splitPreview(data.sale?.netMills ?? 0, [{ userId: a.userId, percent: first }, { userId: b.userId, percent: 100 - first }]) : [];
  const millsOf = (userId: number) => gives.find((give) => give.userId === userId)?.mills ?? 0;
  const record = data.home?.kind === "before_rule";
  const valueOf = (userId: number) => (input.editedUserId === userId ? input.raw : ok ? String(userId === a.userId ? first : 100 - first) : "");
  const type = (userId: number, raw: string) => setTyped({ sig, editedUserId: userId, raw });
  const outcome: Outcome | null = !ok ? null : {
    outcome: "split", key: `split:${first}`, label: `${a.name} ${first}%, ${b.name} ${100 - first}%`, gives,
    shares: [{ userId: a.userId, percent: first }, { userId: b.userId, percent: 100 - first }],
  };
  const send = () => {
    if (outcome !== null && !pending) onDecide(outcome);
  };
  const onEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send();
    }
  };
  const onSlider = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "PageUp" && event.key !== "PageDown") return onEnter(event);
    event.preventDefault();
    const now = first ?? 50;
    type(a.userId, String(Math.max(1, Math.min(99, now + (event.key === "PageUp" ? 10 : -10)))));
  };
  const side = (party: typeof a, tone: "a" | "b") => (
    <label className={`wt-side is-${tone}`}>
      {tone === "a" && <><i className="wt-side-dot is-a" /><span className="wt-nm">{party.name}</span></>}
      {tone === "b" && <span className={`wt-usd${!ok || record ? " is-dim" : ""}`}>{ok ? formatMills(millsOf(party.userId)) : ""}</span>}
      <input className="wt-pct" inputMode="numeric" autoComplete="off" value={valueOf(party.userId)}
        aria-label={`Доля: ${party.name}, %`} aria-invalid={error !== null && input.editedUserId === party.userId} aria-describedby="wt-split-msg"
        onChange={(event) => type(party.userId, event.target.value)} onKeyDown={onEnter} />
      <span className="wt-u">%</span>
      {tone === "a" && <span className={`wt-usd${!ok || record ? " is-dim" : ""}`}>{ok ? formatMills(millsOf(party.userId)) : ""}</span>}
      {tone === "b" && <><span className="wt-nm">{party.name}</span><i className="wt-side-dot is-b" /></>}
    </label>
  );
  return (
    <div className="wt-split-card" role="group" aria-labelledby="wt-split-h">
      <div className="wt-split-h">
        <b id="wt-split-h">Своя пропорция</b>
        <div className="wt-presets">
          {[70, 60, 40, 30].map((value) => (
            <button type="button" key={value} className="wt-preset" aria-pressed={ok && first === value} onClick={() => type(a.userId, String(value))}>{value}/{100 - value}</button>
          ))}
        </div>
      </div>
      <div className="wt-sides">{side(a, "a")}{side(b, "b")}</div>
      <div className={`wt-track${ok ? "" : " is-dim"}`} style={{ ["--p" as string]: String(ok ? first / 100 : 0.5) }}>
        <div className="wt-bar" aria-hidden="true"><i className="a" /><i className="b" /></div>
        <input type="range" className="wt-range" min={1} max={99} step={1} value={ok ? first : 50}
          aria-label={`Доли: ${a.name} и ${b.name}`} aria-valuetext={ok ? `${a.name} ${first}%, ${b.name} ${100 - first}%` : "Доли не выбраны"}
          onChange={(event) => type(a.userId, event.target.value)} onKeyDown={onSlider} />
      </div>
      <div className="wt-split-msg" id="wt-split-msg" aria-live="polite">{error ?? ""}</div>
      <div className="wt-split-f">
        <span className={`wt-sum${record ? " is-rule" : ""}`}>
          {record ? "Запишет только в историю: отчёты и выплаты не изменятся"
            : `Поделит ${formatMills(data.sale?.netMills ?? 0)} между ${personNameForms(a.name).ins} и ${personNameForms(b.name).ins}`}
        </span>
        <Button size="md" variant="secondary" className="wt-split-go" loading={pending && pendingKey === outcome?.key} disabled={!ok || pending} onClick={send}>
          {ok ? `Поделить: ${a.name} ${first}%, ${b.name} ${100 - first}%` : "Поделить: выберите доли"}
        </Button>
      </div>
    </div>
  );
}

type PendingReport = OffPlatformPendingResponse["reports"][number];

/** `onDone` ends when the lines are read again: until then the decided one is still here, its buttons off. */
function OffPlatformLine({ report, line, onDone }: { report: PendingReport; line: PendingReport["lines"][number]; onDone: () => Promise<void> }) {
  const [page, setPage] = useState(report.pages[0] ?? "");
  const decide = useMutation({
    mutationFn: (decision: "confirm" | "reject") => kernel.offPlatformDecide({
      params: { offPlatformId: line.id },
      body: decision === "confirm" ? { decision, pageLabel: page } : { decision },
    }),
    onSuccess: (answer) => {
      toast.success(answer.state === "confirmed" ? `Подтверждено: ${formatMills(line.amountMills)} в сумме ${page}` : "Отклонено: в итог не входит");
      return onDone();
    },
  });
  const off = useMoneyOff() || decide.isPending;
  return (
    <li className="wt-off">
      <div className="wt-off__main">
        <p className="wt-off__what"><Money mills={line.amountMills} strong /> <span>от {line.fromWhom}</span></p>
        <p className="wt-off__why">{line.whatFor}</p>
      </div>
      <div className="wt-off__act">
        {report.pages.length > 1 && (
          <Select value={page} onChange={(event) => setPage(event.target.value)} aria-label="На какую страницу">
            {report.pages.map((one) => <option key={one} value={one}>{one}</option>)}
          </Select>
        )}
        <Button size="sm" variant="primary" loading={decide.isPending && decide.variables === "confirm"} disabled={off} onClick={() => decide.mutate("confirm")}>Подтвердить</Button>
        <Button size="sm" variant="ghost" loading={decide.isPending && decide.variables === "reject"} disabled={off} onClick={() => decide.mutate("reject")}>Отклонить</Button>
      </div>
    </li>
  );
}

/** A report's «мимо площадки»: each line confirmed on a page of the report (it enters its sum) or rejected. */
export function OffPlatformModal({ shiftId, onClose }: { shiftId: number; onClose: () => void }) {
  const queryClient = useQueryClient();
  const read = useQuery({ queryKey: ["sale-claims", "off-platform", shiftId], queryFn: ({ signal }) => kernel.offPlatformPending({ query: { shiftId } }, { signal }) });
  const report = read.data?.reports[0];
  const refresh = async () => {
    void queryClient.invalidateQueries({ queryKey: ["matters"] });
    const answer = await read.refetch();
    if ((answer.data?.reports.length ?? 0) === 0) onClose();
  };
  return (
    <Modal title="Мимо площадки" size="form" onClose={onClose}>
      {read.isPending && <div className="wt-modal"><Skeleton width="80%" /><Skeleton width="60%" /></div>}
      {read.isError && <ErrorState compact onRetry={() => void read.refetch()} retrying={read.isFetching}>Строки не пришли.</ErrorState>}
      {read.data && !report && <p className="wt-modal__hint">Здесь больше ничего не ждёт.</p>}
      {report && (
        <div className="wt-modal">
          <p className="wt-off__head">
            <strong>{report.person.name}</strong>, отчёт за {formatDay(`${report.reportDate}T12:00:00+03:00`)}
            <span className="wt-off__total"> · в отчёте <Money mills={report.totalMills} /></span>
          </p>
          <p className="wt-modal__hint">Со слов чаттера. Подтверждённая сумма войдёт в сумму страницы отчёта новой версией: чаттер сдавать заново не будет.</p>
          <ul className="wt-offs">{report.lines.map((line) => <OffPlatformLine key={line.id} report={report} line={line} onDone={refresh} />)}</ul>
        </div>
      )}
    </Modal>
  );
}

/** All open nobody sales (owner-only, H8): live solo-page suggestion, «Отдать <имя>», pick another person, «Оставить», and «Ждёт отчёта». */
export function NobodyModal({ week, onClose }: { week?: string | undefined; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState<Record<number, number>>({});
  const read = useQuery({
    queryKey: ["sale-claims", "nobody", week ?? "all"],
    queryFn: ({ signal }) => kernel.saleNobody({ query: week ? { week } : {} }, { signal }),
  });
  // Ends when the list is read again (its key is under the claims'): until then the decided sale is still in it, the buttons off.
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["matters"] });
    return queryClient.invalidateQueries({ queryKey: ["sale-claims"] });
  };
  const give = useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: (input: { transactionId: number; userId: number; name: string }) =>
      kernel.saleNobodyGive({ body: { transactionId: input.transactionId, userId: input.userId } }),
    onError: (error) => {
      const reason = error instanceof KernelApiError ? (error.body as { reason?: unknown } | null)?.reason : undefined;
      if (reason === "already_decided" || reason === "not_nobody") {
        toast.error("Эта продажа уже решена: список обновлён");
        void refresh();
      } else {
        writeFailed(error);
      }
    },
    onSuccess: (answer, vars) => {
      toast.success(
        answer.status === "delivered"
          ? `Отдано ${vars.name}: отчёт получил новую версию`
          : answer.status === "draft"
            ? `Отдано ${vars.name}: добавлено в открытый черновик`
            : `Отдано ${vars.name}: ждёт следующего отчёта`,
      );
      return refresh();
    },
  });
  const keep = useMutation({
    meta: { suppressGlobalError: true },
    mutationFn: ({ transactionIds }: { transactionIds: number[]; all?: boolean }) =>
      kernel.saleNobodyKeep({ body: { transactionIds } }),
    onError: (error) => {
      const reason = error instanceof KernelApiError ? (error.body as { reason?: unknown } | null)?.reason : undefined;
      if (reason === "already_decided") {
        toast.error("Часть продаж уже решена: список обновлён");
        void refresh();
      } else {
        writeFailed(error);
      }
    },
    onSuccess: (answer, vars) => {
      toast.success(`Оставлены ничьими: ${answer.kept}`);
      const reread = refresh();
      if (!vars.all) return reread;
      onClose();
      return undefined;
    },
  });
  const data = read.data;
  const candidates = data?.candidates ?? [];
  const waiting = data?.waitingDecisions ?? [];
  const busy = useMoneyOff() || give.isPending || keep.isPending;
  return (
    <Modal
      title="Ничьи продажи"
      size="wide"
      onClose={onClose}
      actions={data && data.sales.length > 0 ? (
        <>
          <Button variant="ghost" onClick={onClose}>Закрыть</Button>
          <Button variant="primary" loading={keep.isPending && keep.variables?.all === true} disabled={busy} onClick={() => keep.mutate({ transactionIds: data.sales.map((sale) => sale.transactionId), all: true })}>Оставить все ничьими</Button>
        </>
      ) : undefined}
    >
      {read.isPending && <div className="wt-modal"><Skeleton width="80%" /><Skeleton width="70%" /></div>}
      {read.isError && <ErrorState compact onRetry={() => void read.refetch()} retrying={read.isFetching}>Список не пришёл.</ErrorState>}
      {data && (
        <div className="wt-modal">
          <p className="wt-modal__hint">
            Ничьи продажи, которые никто не записал себе. Ваше решение они не ждут: чаттер, который писал этому фану,
            сам записывает продажу в свой отчёт. Здесь можно отдать продажу человеку или оставить ничьей.
            Если на странице один активный чаттер, показана подсказка.
          </p>
          {data.sales.length === 0 ? <p className="wt-modal__hint">Открытых ничьих продаж нет.</p> : (
            <>
              <ul className="wt-nobody">
                {data.sales.map((sale) => {
                  const chosenId = picked[sale.transactionId] ?? 0;
                  const chosen = candidates.find((candidate) => candidate.userId === chosenId) ?? null;
                  return (
                    <li key={sale.transactionId} className="wt-nobody__line wt-nobody__line--rich">
                      <span className="wt-nobody__when">{formatDateTime(sale.occurredAt)}</span>
                      <span className="wt-nobody__what">
                        <PageLabel label={sale.pageLabel} />
                        <Fan name={sale.fan.name} username={sale.fan.username} fanRef={sale.fan.fanRef ?? ""} />
                        <span className="wt-sale__kind">{kindWord(sale.kind)}</span>
                        <span className="wt-nobody__why">{sale.words}</span>
                        {sale.suggestion && (
                          <Badge tone="info">один чаттер на странице: {sale.suggestion.name}</Badge>
                        )}
                      </span>
                      <span className="wt-sale__money"><ChainMoney saleId={sale.transactionId}><Money mills={sale.netMills} /></ChainMoney></span>
                      <div className="wt-nobody__act">
                        {sale.suggestion && (
                          <Button
                            size="sm"
                            variant="primary"
                            loading={give.isPending && give.variables?.transactionId === sale.transactionId && give.variables.userId === sale.suggestion.userId}
                            disabled={busy}
                            onClick={() => give.mutate({ transactionId: sale.transactionId, userId: sale.suggestion!.userId, name: sale.suggestion!.name })}
                          >
                            Отдать {sale.suggestion.name}
                          </Button>
                        )}
                        {candidates.length > 0 && (
                          <span className="wt-nobody__pick">
                            <Select
                              value={chosenId === 0 ? "" : String(chosenId)}
                              onChange={(event) => setPicked((prev) => ({ ...prev, [sale.transactionId]: Number(event.target.value) || 0 }))}
                              aria-label="Кому отдать продажу"
                            >
                              <option value="">{sale.suggestion ? "Другому…" : "Кому отдать…"}</option>
                              {candidates.map((candidate) => (
                                <option key={candidate.userId} value={String(candidate.userId)}>
                                  {candidate.name}{candidate.workingPageLabels.includes(sale.pageLabel) ? " (страница)" : ""}
                                </option>
                              ))}
                            </Select>
                            {chosen && (
                              <Button
                                size="sm"
                                variant="secondary"
                                loading={give.isPending && give.variables?.transactionId === sale.transactionId && give.variables.userId === chosen.userId}
                                disabled={busy}
                                onClick={() => give.mutate({ transactionId: sale.transactionId, userId: chosen.userId, name: chosen.name })}
                              >
                                Отдать
                              </Button>
                            )}
                          </span>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={keep.isPending && !keep.variables?.all && keep.variables?.transactionIds.includes(sale.transactionId)}
                          disabled={busy}
                          onClick={() => keep.mutate({ transactionIds: [sale.transactionId] })}
                        >
                          Никому
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
              <p className="wt-nobody__total">{plural(data.sales.length, "продажа", "продажи", "продаж")} на <Money mills={data.totalMills} strong /></p>
            </>
          )}
          {waiting.length > 0 && (
            <section className="wt-modal__block" aria-label="Ждёт отчёта">
              <h3 className="wt-modal__title">Ждёт отчёта <Badge tone="warning">{waiting.length}</Badge></h3>
              <p className="wt-modal__hint">Отдано владельцем: попадёт в черновик следующей смены получателя. Ушедшему человеку отметьте применение командой sale applied.</p>
              <ul className="wt-nobody">
                {waiting.map((one) => (
                  <li key={one.decisionId} className="wt-nobody__line">
                    <span className="wt-nobody__when">{formatDateTime(one.occurredAt)}</span>
                    <span className="wt-nobody__what">
                      <PageLabel label={one.pageLabel} />
                      <Fan name={one.fan.name} username={one.fan.username} fanRef={one.fan.fanRef ?? ""} />
                      <span className="wt-sale__kind">{kindWord(one.kind)}</span>
                      {one.recipients.map((recipient) => (
                        <Badge key={recipient.userId} tone={recipient.isLeft ? "off" : "warning"}>
                          {recipient.name}{recipient.percent < 100 ? ` ${recipient.percent}%` : ""} · {recipient.isLeft ? "ушёл, ждёт sale applied" : "ждёт отчёта"}
                        </Badge>
                      ))}
                    </span>
                    <ChainMoney saleId={one.transactionId}><Money mills={one.netMills} /></ChainMoney>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </Modal>
  );
}

/** Decisions carried over from the ledger whose sale its text did not name: each with the sales it may be. */
export function UnlinkedModal({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const read = useQuery({ queryKey: ["sale-claims", "unlinked"], queryFn: ({ signal }) => kernel.saleDecisionsUnlinked({ signal }) });
  const link = useMutation({
    mutationFn: (input: { decisionId: number; transactionId: number }) => kernel.saleDecisionLink({ params: { decisionId: input.decisionId }, body: { transactionId: input.transactionId } }),
    onSuccess: () => {
      toast.success("Привязано: решение встало на продажу");
      void queryClient.invalidateQueries({ queryKey: ["matters"] });
      // The answer lasts until the list is read again: the tied decision is still in it, its buttons off.
      return read.refetch();
    },
  });
  const off = useMoneyOff() || link.isPending;
  return (
    <Modal title="Решения из ledger без продажи" size="wide" onClose={onClose}>
      {read.isPending && <div className="wt-modal"><Skeleton width="80%" /><Skeleton width="70%" /></div>}
      {read.isError && <ErrorState compact onRetry={() => void read.refetch()} retrying={read.isFetching}>Список не пришёл.</ErrorState>}
      {read.data && (
        <div className="wt-modal">
          <p className="wt-modal__hint">По тексту этих решений продажа не нашлась точно. Выберите её среди продаж страницы рядом с датой: решение встанет выше правила.</p>
          {read.data.decisions.length === 0 && <p className="wt-modal__hint">Всё привязано.</p>}
          {read.data.decisions.map((decision) => (
            <section key={decision.id} className="wt-modal__block">
              <h3 className="wt-modal__title">
                {decision.pageLabel && <PageLabel label={decision.pageLabel} />}{" "}
                {decision.kind === "nobody" ? "никому" : decision.kind === "pot" ? "в общак" : decision.shares.map((share) => `${share.name}${share.percent === 100 ? "" : ` ${share.percent}%`}`).join(" и ")}
                {decision.ledgerDecisionId !== null && <Badge tone="off" className="wt-unlinked__id">ledger №{decision.ledgerDecisionId}</Badge>}
              </h3>
              <p className="wt-question">{decision.words}{decision.saidBy ? ` · сказал ${decision.saidBy}` : ""}</p>
              {decision.candidates.length === 0 ? <p className="wt-modal__hint">Похожих продаж рядом с датой нет.</p> : (
                <ul className="wt-nobody">
                  {decision.candidates.map((sale) => (
                    <li key={sale.transactionId} className="wt-nobody__line">
                      <span className="wt-nobody__when">{formatDateTime(sale.occurredAt)}</span>
                      <span className="wt-nobody__what">
                        <Fan name={sale.fan.name} username={sale.fan.username} fanRef={sale.fan.fanRef ?? ""} showLogin />
                        <span className="wt-sale__kind">{kindWord(sale.kind)}</span>
                      </span>
                      <Money mills={sale.netMills} />
                      <Button size="sm" variant="secondary" loading={link.isPending && link.variables?.transactionId === sale.transactionId} disabled={off}
                        onClick={() => link.mutate({ decisionId: decision.id, transactionId: sale.transactionId })}>Это она</Button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      )}
    </Modal>
  );
}
