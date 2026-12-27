import { ArrowUpRight, Camera, CheckCheck, CircleAlert, FileText, Film, Pencil, Video, Wallet } from "lucide-react";
import { Pause, Send } from "@agency_hub_core/ui/icons";
import { Fragment } from "react";
import type { CustomBoardOrder, CustomOrderDetailResponse, CustomOrderFacts } from "@agency_hub_core/contracts";
import { cx } from "@agency_hub_core/ui";
import { formatTimeOfDay } from "@agency_hub_core/look/format";
import { telegramHref } from "./data";
import { elapsed, factWords, FACT_STEPS, moveWords, shortDay, toneOf, type FactsOrder } from "./facts-words";

type Step = keyof CustomOrderFacts;
const LABEL = { paid: "Оплата", atModel: "Модель", shot: "Съёмка", given: "Фан" };
const ICON = { paid: Wallet, atModel: FileText, shot: Video, given: Send };

/** A stable colour shared by the model filter, initials, chat and calendar. */
export function tint(name: string | null) {
  if (!name) return undefined;
  const hash = [...name.toLowerCase()].reduce((acc, letter) => (acc * 31 + letter.charCodeAt(0)) | 0, 0);
  return `cf-tint-${Math.abs(hash) % 4}`;
}

function photoOnly(order: CustomBoardOrder) {
  if (order.card?.wantsVideo !== undefined) return !order.card.wantsVideo;
  return /фото/iu.test(order.volume ?? "") && !/мин|видео|сек/iu.test(order.volume ?? "");
}

export function stageOf(order: CustomBoardOrder, now: string) {
  const move = moveWords(order);
  const photo = photoOnly(order);
  const what = move.what ?? order.stateWord;
  const action = order.holdReason ?? (order.move?.giver === "taker" ? "Отдать фану"
    : order.facts.paid.value === "conflict" ? "Проверить возврат"
    : order.state === "refused" ? "Решить по отказу"
    : order.issue && order.burning ? "Сверить данные"
    : what === "снять" ? (photo ? "Снять фото" : "Снять видео")
    : what.charAt(0).toUpperCase() + what.slice(1));
  const asked = order.fanAskedAt;
  const waiting = order.timer?.since ?? (order.state === "shot" && !order.sentAt ? order.stateAt : null);
  const askedFor = asked && elapsed(asked, now);
  const waited = waiting && elapsed(waiting, now);
  const note = order.holdReason ? null
    : order.issue && order.burning ? order.issue.text
    : asked && order.burning ? askedFor ? `спросил ${askedFor} назад` : "фан спросил"
    : order.facts.paid.value === "conflict" ? "возврат оплаты"
    : order.sentAt && order.facts.given.value === "part" ? "ещё не открыл"
    : waited ? `ждёт ${waited}`
    : order.stateNote && ["revision", "refused", "partly"].includes(order.state) ? order.stateNote
    : order.state === "given" || order.state === "closed" ? order.givenBy : `с ${shortDay(order.stateAt)}`;
  const key = activeStep(order);
  const Icon = order.holdReason ? Pause : (order.issue && order.burning) || order.facts[key].value === "conflict" ? CircleAlert
    : order.state === "revision" ? Pencil : photo && key === "shot" ? Camera
    : order.facts.given.value === "yes" ? CheckCheck : ICON[key];
  return { action, Icon, who: order.holdReason ? null : move.who, note };
}

function activeStep(order: FactsOrder): Step {
  const { facts } = order;
  if (facts.paid.value === "conflict") return "paid";
  if (facts.given.value !== "no") return "given";
  if (facts.shot.value !== "no") return "shot";
  return facts.atModel.value === "wait" ? "atModel" : "paid";
}

function ring(order: FactsOrder, key: Step) {
  const value = order.facts[key].value;
  const active = activeStep(order) === key;
  return cx("cf-ring", value === "yes" && "cf-ring--yes", value === "part" && "cf-ring--half",
    active && value !== "yes" && (order.holdReason ? "cf-ring--off" : `cf-ring--${toneOf(order)}`));
}

export function FactChain({ order, Icon }: { order: CustomBoardOrder; Icon: typeof Video }) {
  const current = activeStep(order);
  const description = FACT_STEPS.map(({ key, label }) => `${label}: ${factWords(key, order.facts[key], order)}`).join(", ");
  return (
    <span className="cf-chain" role="img" aria-label={description}>
      {FACT_STEPS.map(({ key }, i) => {
        const value = order.facts[key].value;
        return (
          <Fragment key={key}>
            {i > 0 && <i className={cx("cf-ln", value !== "no" && (value !== "wait" || !order.holdReason) && "cf-ln--yes")} />}
            {key === current ? <i className={ring(order, key)}><Icon /></i>
              : <i className={cx("cf-dot", value === "yes" && "cf-dot--yes", value === "part" && "cf-dot--half", value === "conflict" && "cf-dot--conflict")} />}
          </Fragment>
        );
      })}
    </span>
  );
}

/** Evidence dates only. Never substitute record creation for payment, or time a step across missing evidence. */
export function Timeline({ detail }: { detail: CustomOrderDetailResponse }) {
  const { order, payments, history, messages, serverNow } = detail;
  const last = (event: string) => history.findLast((item) => item.event === `custom_order.${event}`);
  const delivery = messages.findLast((message) => message.kind === "delivery" && !message.retractedAt);
  const card = messages.find((message) => message.kind === "repost" && !message.retractedAt);
  const times = [
    order.paidWord?.at ?? payments.map((payment) => payment.at).sort()[0],
    order.facts.atModel.value === "yes" ? card?.at ?? last("at_model")?.at : null,
    order.facts.shot.value === "yes" ? delivery?.at ?? last("shot")?.at : null,
    order.givenAt ?? order.sentAt,
  ];
  const current = activeStep(order);
  return (
    <ol className="cf-steps">
      {FACT_STEPS.map(({ key }, index) => {
        const fact = order.facts[key];
        const from = times[index];
        const next = FACT_STEPS[index + 1];
        const waiting = next?.key === current && order.facts[current].value === "wait" && !order.holdReason;
        const to = times[index + 1] ?? (waiting ? serverNow : null);
        const duration = from && to ? elapsed(from, to) : null;
        const stamp = from ? `${shortDay(from)}, ${formatTimeOfDay(from)}` : null;
        const Icon = fact.value === "conflict" ? CircleAlert : key === "shot" && order.card.wantsVideo === false ? Camera : ICON[key];
        const ref = key === "atModel" ? card?.telegramRef ?? order.telegramRefs[0] : null;
        return (
          <li key={key} className={cx("cf-step", fact.value === "no" && "cf-step--no")}>
            {index < 3 && (
              <i className={cx("cf-way", fact.value === "yes" && "cf-way--yes")}>
                {duration && <em className={waiting ? `cf-tone-${toneOf(order)}` : undefined}>{duration}</em>}
              </i>
            )}
            <i className={ring(order, key)}><Icon /></i>
            <b>{LABEL[key]}</b>
            {key === "shot" && delivery?.telegramRef && (
              <small><a className="cf-tg" href={telegramHref(delivery.telegramRef)} target="_blank" rel="noreferrer">
                <Film /><span>{delivery.excerpt || "Сдача"}</span><ArrowUpRight />
              </a></small>
            )}
            {ref ? <small><a className="cf-tg" href={telegramHref(ref)} target="_blank" rel="noreferrer">{stamp ?? "Карточка"}<ArrowUpRight /></a></small>
              : stamp && <small>{stamp}</small>}
            {(fact.note || fact.value === "part" || fact.value === "unknown" || (fact.value === "yes" && !stamp) || (key === "paid" && fact.value === "no")) && (
              <small className={fact.value === "conflict" ? "cf-tone-danger" : undefined}>{factWords(key, fact, order)}</small>
            )}
          </li>
        );
      })}
    </ol>
  );
}
