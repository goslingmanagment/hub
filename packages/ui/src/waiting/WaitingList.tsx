import { CircleCheck, ExternalLink } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import {
  WAITING_PRODUCTS, waitingGroupOf, waitingProductOf, waitingToneOf, worstWaitingTone,
  type ClientSendCustodyListItem, type Matter, type TeamLedgerQuestion, type WaitingProductId, type WaitingTone,
} from "@agency_hub_core/contracts";
import { Button } from "../components/Button.js";
import { StatusDot } from "../components/Badge.js";
import { Disclosure } from "../components/Disclosure.js";
import { fanText } from "../components/Fan.js";
import { Notice } from "../components/Notice.js";
import { formatDay, formatDateTime, formatMills, formatWeekdayDay } from "../format.js";
import { partLabel, purposeLabel } from "../heldSends.js";
import { ruPlural } from "../plural.js";
import { postFlagWord } from "../shiftReports.js";
import { WAITING_GROUPS, contentopsLink, groupOf, quoted, uncheckedWords, waitedFor, waitingSince, type WaitingGroupId } from "./kinds.js";

/**
 * «Ждут вас» (ecosystem plan §6, package K): one list of everything that waits
 * for the person — the old sections of «Решения» and «Ждут вас» of the console
 * as kinds of the same list, and the new checks. One line per matter: what it
 * is, what it is about, how long it waits, the one action or the link. The
 * longest waiting first in each group; what only informs stands apart at the
 * end and counts nowhere. A kind whose source did not answer is said once at
 * the top: «не проверено» is never «всё хорошо». The address is today's
 * `/waiting` (`/decisions` leads here): its anchors (`#questions`, `#reports`, `#customs`, `#held`,
 * and Hub's `#people`, `#ledger`) open the list of that group alone;
 * `?send=` opens a held send's resolve, as before.
 */


interface Line {
  /** Unique on the screen: the matter's id, or a count row's id (`row:customs`). */
  key: string;
  matter: Matter | null;
  group: WaitingGroupId;
  since: string;
  title: ReactNode;
  about: ReactNode[];
  action: ReactNode;
  /** What the line counts for in its group's number: a matter 1, a count row its count (the Home counts the same way). */
  weight?: number;
  postLinks?: ReactNode;
}

/** A held send (the custody list's item). */
export type HeldSend = ClientSendCustodyListItem;

export interface FanRefOnPage {
  pageLabel: string;
  fanRef: string;
}

export interface KnownFan {
  name: string | null;
  username: string | null;
}

/**
 * What a line needs beyond its matter, from the app that draws the list: the question's words, the held send, the
 * fan's name, the windows a line opens (Workboard opens them in place; Hub opens Workboard on them) and the links.
 */
export interface WaitingContext {
  question: (id: unknown) => TeamLedgerQuestion | undefined;
  held: (id: string) => HeldSend | undefined;
  fanOf: (fan: FanRefOnPage) => KnownFan | undefined;
  openSend: (attemptId: string) => void;
  /** Opens one of package G's windows: a dispute, «мимо площадки», the week's nobody's sales, the unlinked decisions. */
  open: (param: "dispute" | "claim" | "offPlatform" | "nobody" | "unlinked", value: string) => void;
  /** A matter's link (a path of either product): Workboard's own inside Workboard, anything else by a page load. */
  link: (link: string, children: ReactNode) => ReactNode;
  /** A colleague's take of the viewer's own sale, answered in the line («Понятно», «Не согласен»): Workboard's. */
  answerClaim?: (claimId: number) => ReactNode;
  /** In the personal beta, repeated copy requests for one model share a row with a link per shift. */
  combineReportPosts?: boolean;
  /** A line's title as the link to what it is about (quiet: the title's own ink, a line under it). */
  titleLink?: (link: string, children: ReactNode) => ReactNode;
  /** «Проверено» on a chargeback or a refund to review (its event's number): the owner's own step for out-of-scope events. */
  ackChargeback?: (eventId: number) => ReactNode;
  /** Optional inline decision cards rendered above review-only rows inside the «Чарджбэки» group (Workboard). */
  renderChargebackDecisions?: (matters: readonly Matter[]) => ReactNode;
}
type Context = WaitingContext;

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);
const number = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** A message in Telegram (a question, a post): another site, a new tab. */
function TelegramLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="wt-go">
      {children}
      <ExternalLink size={14} strokeWidth={1.75} aria-hidden />
    </a>
  );
}

function fanWords(fan: KnownFan | undefined, fanRef: string | null, fallback: string | null = null): string | null {
  if (fanRef === null) return fallback;
  return fanText({ name: fan?.name ?? fallback, username: fan?.username ?? null, fanRef });
}

/** What a chargeback did to the page's money, as its review line says it (0454 `payment_reversals.state`). */
const REVERSAL_STATE_WORDS: Readonly<Record<string, string>> = {
  linked: "вычтено из выручки",
  sale_not_counted: "продажа не была засчитана",
  unresolved: "продажа не найдена, не вычтено",
  unlinked: "площадка не раскрыла продажу, не вычтено",
};

/** One line of a matter: the kinds the list knows get their words; any other shows its own title and link. */
function lineOf(matter: Matter, context: Context): Line {
  const evidence = matter.evidence;
  const pages = matter.pageLabels;
  const base: Line = {
    key: String(matter.id),
    matter,
    group: groupOf(matter.kind),
    since: waitingSince(matter),
    title: matter.title,
    about: pages.length > 0 ? [pages.join(", ")] : [],
    action: matter.link ? context.link(matter.link, "Открыть") : null,
  };
  switch (matter.kind) {
    case "ledger.sale_question": {
      const question = context.question(evidence.questionId);
      const net = number(evidence.netMills);
      const fan = question?.fanRef ? fanWords(context.fanOf({ pageLabel: question.pageLabel, fanRef: question.fanRef }), question.fanRef, question.fanName) : question?.fanName ?? null;
      return {
        ...base,
        title: question?.question ?? matter.title,
        about: [fan, ...pages, net === null ? "ещё не оплачено" : formatMills(net)].filter((part): part is string => part !== null),
        action: question?.sourceLink ? <TelegramLink href={question.sourceLink}>Сообщение</TelegramLink> : <span className="wt-quiet">ответ в чате Генгара</span>,
      };
    }
    case "ledger.report_post": {
      const day = text(evidence.reportDate);
      const flags = Array.isArray(evidence.flags) ? evidence.flags.filter((flag): flag is string => typeof flag === "string") : [];
      const total = number(evidence.totalMills);
      const telegram = text(evidence.telegram);
      return {
        ...base,
        title: "Пост в «Отчётности» не разобран",
        about: [day ? formatWeekdayDay(`${day}T12:00:00+03:00`) : null, flags.length > 0 ? flags.map(postFlagWord).join(", ") : null, total === null ? null : `в посте ${formatMills(total)}`, ...pages]
          .filter((part): part is string => part !== null),
        action: telegram ? <TelegramLink href={telegram}>Пост</TelegramLink> : null,
      };
    }
    case "traffic.link_unbound": {
      // A new OnlyFans link without a source: the source it probably is (the server's proposal), then its page.
      const proposed = evidence.proposedChannel as { title?: unknown } | null | undefined;
      const title = text(proposed?.title);
      return { ...base, about: [...(title ? [`похоже на ${title}`] : []), ...pages] };
    }
    case "report.post_fix": {
      // The author's line opens their report of the day in «Мои смены» (the matter's link); the owner's (oversight),
      // «Выплаты → Отчёты» of that week: where each reader sees the post's numbers against Hub's.
      if (matter.mine) return base;
      const day = text(evidence.day);
      return { ...base, action: context.link(`/workboard/money/reports?${day === null ? "" : `week=${day}&`}questions=1`, "Открыть") };
    }
    case "ledger.paid_day_changed": {
      const was = number(evidence.postedMills);
      const now = number(evidence.newMills);
      const model = text(evidence.model);
      return {
        ...base,
        about: [was !== null && now !== null ? `было ${formatMills(was)}, стало ${formatMills(now)}` : null, model, "войдёт в выплату после вашего «да» в ledger"]
          .filter((part): part is string => part !== null),
        action: matter.link ? context.link(matter.link, "В выплатах") : null,
      };
    }
    case "send.held": {
      const attemptId = text(evidence.attemptId) ?? matter.object?.id ?? "";
      const send = context.held(attemptId);
      const purpose = text(evidence.purpose);
      const sentBy = text(evidence.sentBy);
      const title = send ? `${purposeLabel(send.purpose)}, ${partLabel(send)}` : purpose ? `${purposeLabel(purpose)}: отправка без отчёта` : matter.title;
      return {
        ...base,
        title,
        about: [send ? fanWords(context.fanOf(send), send.fanRef) : null, ...pages, sentBy ? `отправлял ${sentBy}` : null].filter((part): part is string => part !== null),
        action: <Button size="sm" variant="secondary" onClick={() => context.openSend(attemptId)}>Разобрать</Button>,
      };
    }
    case "sale.claim": {
      // A colleague wrote the viewer's sale to themself: counted as written, «Понятно» or «Не согласен» (no deadline).
      const claimId = number(evidence.claimId);
      const why = text(evidence.note);
      if (!matter.mine || claimId === null || context.answerClaim === undefined) return base;
      return {
        ...base,
        // The title opens the viewer's board at that row: the answers stay two, on one line.
        title: matter.link && context.titleLink ? context.titleLink(matter.link, matter.title) : matter.title,
        about: [...pages, why === null ? null : quoted(why)].filter((part): part is string => part !== null),
        action: context.answerClaim(claimId),
      };
    }
    case "sale.dispute": {
      const net = number(evidence.netMills);
      const why = Array.isArray(evidence.why) ? evidence.why : [];
      // A side's «Не согласен» to Gengar's decision is an appeal, no dispute of two words: Hub's title of a sale says so
      // («Апелляция на решение Генгара: …»), the line says it of any other.
      const appeal = why.includes("appeal");
      const reason = appeal ? (/^Апелляция/u.test(matter.title) ? null : "апелляция на решение Генгара")
        : why.includes("disagree") ? "вторая сторона не согласна" : why.includes("silence") ? "вторая сторона не ответила за сутки"
          : why.includes("paid") ? "день коллеги уже выплачен"
            : why.includes("double") ? "продажа посчитана в двух отчётах" : why.includes("imported") ? "вопрос из ledger" : "спросить некого";
      const transactionId = number(evidence.transactionId);
      return {
        ...base,
        about: [...pages, net === null ? null : formatMills(net), reason].filter((part): part is string => part !== null),
        action: (
          <Button size="sm" variant="secondary" onClick={() => (transactionId !== null ? context.open("dispute", String(transactionId)) : context.open("claim", String(matter.object?.id ?? "")))}>
            Решить
          </Button>
        ),
      };
    }
    case "sale.pot_offer": {
      // The board's «в общак»: the owner answers in the dispute window — «В общак», «Вернуть», «Никому».
      const net = number(evidence.netMills);
      const transactionId = number(evidence.transactionId);
      return {
        ...base,
        about: [...pages, net === null ? null : formatMills(net), "отдают в общак"].filter((part): part is string => part !== null),
        action: transactionId === null ? null : <Button size="sm" variant="secondary" onClick={() => context.open("dispute", String(transactionId))}>Решить</Button>,
      };
    }
    case "off_platform.pending": {
      const lines = Array.isArray(evidence.lines) ? (evidence.lines as Array<{ amountMills?: unknown; fromWhom?: unknown; whatFor?: unknown }>) : [];
      const shiftId = number(evidence.shiftId);
      return {
        ...base,
        about: [...lines.slice(0, 2).map((line) => `${lines.length > 1 && typeof line.amountMills === "number" ? `${formatMills(line.amountMills)} ` : ""}от ${String(line.fromWhom ?? "")}: ${String(line.whatFor ?? "")}`), "со слов чаттера"],
        action: shiftId === null ? null : <Button size="sm" variant="secondary" onClick={() => context.open("offPlatform", String(shiftId))}>Разобрать</Button>,
      };
    }
    case "sale.nobody_week": {
      const week = text(evidence.week);
      return {
        ...base,
        about: ["никто не взял в отчёт", "дни, где сданы все смены"],
        action: week === null ? null : <Button size="sm" variant="secondary" onClick={() => context.open("nobody", week)}>Посмотреть</Button>,
      };
    }
    case "sale.decisions.unlinked": {
      return { ...base, about: ["перенесены из ledger, продажа по тексту не нашлась"], action: <Button size="sm" variant="secondary" onClick={() => context.open("unlinked", "1")}>Привязать</Button> };
    }
    case "extension.critical": {
      const total = number(evidence.total);
      return { ...base, about: total === null ? [] : [`${total} за 7 дней`] };
    }
    case "incident.open": {
      // The always-on ChatSpace tab signed out of OnlyMonster: the one move is to sign in again on its screen.
      if (text(evidence.incidentKey) !== "chatspace_tab:global:signed_out" || !matter.link) return base;
      return { ...base, about: ["пока вкладка не войдёт, лента OnlyFans идёт только из открытых вкладок чаттеров"], action: context.link(matter.link, "Войти на экране") };
    }
    case "chargeback.review": {
      // A chargeback or a refund that took money back: in-scope events wait for an owner clawback decision in Workboard;
      // out-of-scope review events keep «Проверено» (the owner's own step) and their link.
      const eventId = number(evidence.eventId);
      const net = number(evidence.netMills);
      const reversedAt = text(evidence.reversedAt);
      const custom = text(evidence.customCode);
      const needsDecision = evidence.needsDecision === true;
      if (needsDecision) {
        return {
          ...base,
          about: [
            ...pages,
            net === null ? null : `на руки ${formatMills(net)}`,
            reversedAt === null ? null : `${text(evidence.kind) === "refund" ? "возврат" : "чарджбэк"} ${formatDay(reversedAt)}`,
            "ждёт решения по вычету",
            custom === null ? null : `кастом ${custom}`,
            `событие #${eventId ?? "?"}`,
          ].filter((part): part is string => part !== null),
          action: matter.link ? context.link(matter.link, "Решить") : null,
        };
      }
      const fan = matter.link && !matter.link.includes("#chargebacks") ? context.link(matter.link, "Фан") : null;
      const ack = eventId === null || context.ackChargeback === undefined ? null : context.ackChargeback(eventId);
      return {
        ...base,
        about: [
          ...pages,
          net === null ? null : `на руки ${formatMills(net)}`,
          reversedAt === null ? null : `${text(evidence.kind) === "refund" ? "возврат" : "чарджбэк"} ${formatDay(reversedAt)}`,
          REVERSAL_STATE_WORDS[text(evidence.state) ?? ""] ?? null,
          custom === null ? null : `кастом ${custom}`,
          `событие #${eventId ?? "?"}`,
        ].filter((part): part is string => part !== null),
        action: ack === null ? fan : <span className="wt-answer">{fan}{ack}</span>,
      };
    }
    case "people.login_unlinked": {
      const namesake = evidence.namesake as { name?: unknown; state?: unknown; leftOn?: unknown } | null | undefined;
      const tail = namesake && typeof namesake.name === "string"
        ? `похож на ${namesake.name}${namesake.state === "left" ? `, ${text(namesake.leftOn) ? `ушёл ${formatDay(`${String(namesake.leftOn)}T12:00:00+03:00`)}` : "ушёл"}` : ""}; свяжите вход с человеком или отключите его`
        : "свяжите вход с человеком или отключите его";
      return { ...base, about: [tail] };
    }
    case "people.left_with_access": {
      const logins = Array.isArray(evidence.logins) ? evidence.logins.join(", ") : "";
      const tokens = number(evidence.deviceTokens) ?? 0;
      const keys = Array.isArray(evidence.agentKeys) ? evidence.agentKeys.join(", ") : "";
      return {
        ...base,
        about: [logins ? `входы: ${logins}` : null, tokens > 0 ? `${tokens} ${ruPlural(tokens, "устройство", "устройства", "устройств")}` : null, keys ? `ключи: ${keys}` : null]
          .filter((part): part is string => part !== null),
      };
    }
    case "people.access_idle": {
      const people = Array.isArray(evidence.people) ? (evidence.people as Array<{ name?: unknown; pages?: unknown }>) : [];
      const since = text(evidence.activitySince);
      return {
        ...base,
        about: [
          ...people.map((person) => `${String(person.name ?? "")}: ${Array.isArray(person.pages) ? person.pages.join(", ") : ""}`),
          since ? `работа в расширении известна с ${formatDay(`${since}T12:00:00+03:00`)}` : null,
        ].filter((part): part is string => part !== null),
      };
    }
    case "ledger.check": {
      const summary = text(evidence.summary);
      return { ...base, about: summary ? [summary] : [], action: <span className="wt-quiet">в ledger</span> };
    }
    case "ledger.sheet_column": {
      const tabs = Array.isArray(evidence.tabs) ? (evidence.tabs as Array<{ model?: unknown; tab?: unknown; lastColumn?: unknown }>) : [];
      return {
        ...base,
        about: tabs.map((tab) => `${String(tab.model)}/${String(tab.tab)}: ${text(tab.lastColumn) ? `последняя колонка ${formatDay(`${String(tab.lastColumn)}T12:00:00+03:00`)}` : "колонок нет"}`),
        action: <span className="wt-quiet">добавьте блок недели</span>,
      };
    }
    case "ledger.off_platform": {
      const net = number(evidence.netMills);
      const saidBy = text(evidence.saidBy);
      const telegram = text(evidence.telegram);
      return {
        ...base,
        about: [net === null ? "сумма не названа" : formatMills(net), saidBy ? `со слов ${saidBy}` : null, ...pages].filter((part): part is string => part !== null),
        action: telegram ? <TelegramLink href={telegram}>Сообщение</TelegramLink> : <span className="wt-quiet">в ledger</span>,
      };
    }
    // ContentOps' findings say it all in their title (the custom, where it lies or where the plan puts it).
    case "contentops.custom_copy":
    case "contentops.custom_in_plan":
      return { ...base, action: <ContentopsLink href={contentopsLink(matter)} /> };
    default:
      // Another ContentOps kind: its model's inbox, nearer than nothing.
      return matter.kind.startsWith("contentops.") && !matter.link ? { ...base, action: <ContentopsLink href={contentopsLink(matter)} /> } : base;
  }
}

/** «Открыть в ContentOps»: another product, a new tab (its sign-in is Hub's). */
function ContentopsLink({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="wt-go">
      Открыть в ContentOps
      <ExternalLink size={14} strokeWidth={1.75} aria-hidden />
    </a>
  );
}

function LineRow({ line, now }: { line: Line; now: number }) {
  // A page the title already names is not said twice.
  const about = typeof line.title === "string" ? line.about.filter((part) => typeof part !== "string" || !(line.title as string).includes(part)) : line.about;
  return (
    <li className="wt-line">
      <div className="wt-line__main">
        <span className="wt-line__title">{line.title}</span>
        {about.length > 0 && (
          <span className="wt-line__about">
            {about.map((part, index) => (
              <Fragment key={index}>
                {index > 0 && <span aria-hidden className="wt-dot"> · </span>}
                <span>{part}</span>
              </Fragment>
            ))}
          </span>
        )}
      </div>
      {line.postLinks ?? <>
        <span className="wt-line__age" title={`С ${formatDateTime(line.since, { yearUnlessCurrent: true })}`}>{waitedFor(line.since, now)}</span>
        <span className="wt-line__go">{line.action}</span>
      </>}
    </li>
  );
}

/** A long group shows its longest waiting lines and the rest on a press. */
const GROUP_SHOWN = 10;

/** A group's dot, as the console Home's chip draws it: red broken, orange outcome unknown (contracts waiting-groups.ts). */
const TONE_WORDS: Readonly<Record<WaitingTone, { tone: "danger" | "warning"; label: string }>> = {
  bad: { tone: "danger", label: "Что-то сломано" },
  warn: { tone: "warning", label: "Исход неизвестен или не проверено" },
};

function Group({
  id,
  title,
  lines,
  now,
  tone = null,
  customChargebacks = null,
}: {
  id: WaitingGroupId;
  title: string;
  lines: readonly Line[];
  now: number;
  tone?: WaitingTone | null;
  customChargebacks?: ReactNode;
}) {
  const [all, setAll] = useState(false);
  const visibleLines = customChargebacks !== null
    ? lines.filter((line) => line.matter?.kind !== "chargeback.review" || line.matter.evidence.needsDecision !== true)
    : lines;
  const shown = all ? visibleLines : visibleLines.slice(0, GROUP_SHOWN);
  return (
    <section className="wt-group" id={id} aria-labelledby={`wt-${id}`}>
      <h2 className="wt-group__title" id={`wt-${id}`}>
        {tone !== null && <StatusDot tone={TONE_WORDS[tone].tone} label={TONE_WORDS[tone].label} />}
        {title}
        <span className="wt-group__count">{lines.reduce((sum, line) => sum + (line.weight ?? 1), 0)}</span>
      </h2>
      {customChargebacks}
      {shown.length > 0 && (
        <ul className="wt-lines">
          {shown.map((line) => <LineRow key={line.key} line={line} now={now} />)}
        </ul>
      )}
      {shown.length < visibleLines.length && (
        <button type="button" className="wt-link wt-more" onClick={() => setAll(true)}>
          показать ещё {visibleLines.length - shown.length}
        </button>
      )}
    </section>
  );
}

/** Whom a matter waits for, as the line of «Ждут других» says it. */
const ROLE_WORD: Readonly<Record<string, string>> = { owner: "владелец", team_lead: "тимлид", chatter: "чаттеры" };
function whoseWord(matter: Matter): string {
  // The person's name (as «Люди» and «Кастомы» say it), the login of a login that is nobody's.
  return matter.owner.kind === "user" ? matter.owner.displayName ?? (matter.owner.username || `вход №${matter.owner.userId}`) : ROLE_WORD[matter.owner.role] ?? matter.owner.role;
}

/** «Кастомы»'s orders paid or shot and not given (no matter stands for them): one line of the group, its count its weight. */
function orderLines(orders: number, now: number, context: Context): Line[] {
  if (orders <= 0) return [];
  return [{
    key: "orders:customs",
    weight: orders,
    matter: null,
    group: "customs",
    since: new Date(now).toISOString(),
    title: `Кастомы оплачены, не отданы: ${orders}`,
    about: [],
    action: context.link("/workboard/customs", "Открыть доску"),
  }];
}

export interface WaitingListProps {
  /** The viewer's matters (`mattersList`): what waits for them (`mine`) and, below, what waits for others. */
  matters: readonly Matter[];
  /** Whether each kind's source answered (`mattersList.kinds`). */
  kinds: readonly { kind: string; checked: string }[];
  now: number;
  /** The custom orders paid or shot and not given that wait for the viewer (`mattersWaiting.customOrders`). */
  customOrders: number;
  /** The page filter: only the lines of this page (and the ones of no page). */
  page: string | null;
  /** The address's anchor: one group alone. */
  only: WaitingGroupId | null;
  context: WaitingContext;
  /** Only this product's lines: the owner's Workboard is Workboard's part (the rest waits in Hub). */
  cut?: WaitingProductId;
  /** The owner's combined list in Hub: the groups under their product (Hub · Workboard · ContentOps). */
  byProduct?: boolean;
}

/** What the screen's header says about the list. */
export interface WaitingSummary {
  /** Lines that wait (not «Для сведения»). */
  waiting: number;
  /** Lines of «Для сведения». */
  info: number;
  /** Lines that wait on pages other than the chosen one. */
  elsewhere: number;
  /** The one group shown, by the anchor. */
  onlyTitle: string | null;
}

/** One request per model, keeping every board accessible. Older rows may only have a shift number. */
function combinePosts(lines: Line[], context: WaitingContext): Line[] {
  const groups = new Map<string, Matter[]>();
  const visible = lines.filter(({ matter }) => {
    if (matter?.kind !== "shift.report.post_missing" || !matter.link) return true;
    const key = text(matter.evidence.modelSlug) ?? matter.title;
    const group = groups.get(key) ?? [];
    group.push(matter);
    groups.set(key, group);
    return group.length === 1;
  });
  return visible.map((line) => {
    const m = line.matter;
    if (m?.kind !== "shift.report.post_missing" || !m.link) return line;
    const posts = groups.get(text(m.evidence.modelSlug) ?? m.title)!;
    if (posts.length < 2) return line;
    const pages = [...new Set(posts.flatMap((post) => post.pageLabels))];
    const dates = posts.map((post) => {
      const day = text(post.evidence.reportDate);
      return day && Number.isFinite(Date.parse(day)) ? formatDay(day) : null;
    });
    const postLinks = <span className="wt-post-links">
      {posts.map((post, index) => {
        const date = dates[index];
        const id = number(post.evidence.shiftId) ?? post.object?.id ?? post.id;
        const label = !date ? `Смена №${id}` : dates.indexOf(date) === dates.lastIndexOf(date) ? date : `${date} №${id}`;
        return <Fragment key={post.id}>{context.link(post.link!, label)}</Fragment>;
      })}
    </span>;
    return { ...line, weight: posts.length, about: pages.length ? [pages.join(", ")] : [], postLinks };
  });
}

function arrange(props: WaitingListProps) {
  const { matters, page, only, context, cut, now } = props;
  const inCut = (kind: string) => cut === undefined || waitingProductOf(kind) === cut;
  const onPage = (matter: Matter) => page === null || matter.pageLabels.length === 0 || matter.pageLabels.includes(page);
  // What waits for the viewer themself is the list; what waits for someone else is oversight below, counted nowhere.
  const mine = matters.filter((matter) => matter.mine && inCut(matter.kind));
  const orders = page === null && inCut("custom.order") ? orderLines(props.customOrders, now, context) : [];
  const lines = [...mine.filter(onPage).map((matter) => lineOf(matter, context)), ...orders];
  const elsewhere = page === null ? 0 : mine.filter((matter) => !onPage(matter) && groupOf(matter.kind) !== "info").length;
  const shown = only === null ? lines : lines.filter((line) => line.group === only);
  const groups = WAITING_GROUPS.map((group) => ({
    ...group,
    lines: shown.filter((line) => line.group === group.id).sort((left, right) => left.since.localeCompare(right.since) || left.key.localeCompare(right.key)),
  })).filter((group) => group.lines.length > 0);
  const others = matters.filter((matter) => !matter.mine && onPage(matter) && inCut(matter.kind))
    .map((matter) => {
      const line = lineOf(matter, context);
      return { ...line, about: [`ждёт: ${whoseWord(matter)}`, ...line.about] };
    })
    .filter((line) => only === null || line.group === only)
    .sort((left, right) => left.since.localeCompare(right.since) || left.key.localeCompare(right.key));
  const waiting = groups.filter((group) => group.id !== "info");
  const count = waiting.reduce((sum, group) => sum + group.lines.length, 0);
  if (context.combineReportPosts) {
    const reports = groups.find((group) => group.id === "reports");
    if (reports) reports.lines = combinePosts(reports.lines, context);
  }
  const info = groups.find((group) => group.id === "info");
  const uncheckedKinds = props.kinds.filter((kind) => kind.checked === "no" && inCut(kind.kind)).map((kind) => kind.kind);
  const onlyTitle = only === null ? null : WAITING_GROUPS.find((group) => group.id === only)?.title ?? null;
  return { waiting, info, others, elsewhere, uncheckedKinds, onlyTitle, count };
}

export function waitingSummary(props: WaitingListProps): WaitingSummary {
  const { count, info, elsewhere, onlyTitle } = arrange(props);
  return { waiting: count, info: info?.lines.length ?? 0, elsewhere, onlyTitle };
}

/**
 * The list of «Ждут вас», one for every product (products plan §4.4): Workboard draws it as its own list (the owner's
 * cut to Workboard), Hub as the owner's whole list grouped by product. The app reads the matters and draws the header
 * and the windows; the lines, their words, groups, order, tones and «не проверено» are this.
 */
export function WaitingList(props: WaitingListProps) {
  const { waiting, info, others, uncheckedKinds, onlyTitle, count } = arrange(props);
  const { now, page } = props;
  const unchecked = uncheckedWords(uncheckedKinds);
  // A group's tone, as the Home's chip has it: its worst matter's; a group with a kind not checked at least orange.
  const toneOf = (group: { id: WaitingGroupId; lines: readonly Line[] }): WaitingTone | null => worstWaitingTone([
    ...group.lines.map((line) => (line.matter === null ? null : waitingToneOf(line.matter.kind))),
    uncheckedKinds.some((kind) => waitingGroupOf(kind) === group.id) ? "warn" : null,
  ]);
  const sheet = (groups: typeof waiting) => (
    <div className="wt-sheet">
      {groups.map((group) => {
        const decisionMatters = group.id === "chargebacks" && props.context.renderChargebackDecisions !== undefined
          ? group.lines
            .map((line) => line.matter)
            .filter((matter): matter is Matter => matter !== null && matter.kind === "chargeback.review" && matter.evidence.needsDecision === true)
          : [];
        const customChargebacks = decisionMatters.length > 0
          ? props.context.renderChargebackDecisions?.(decisionMatters) ?? null
          : null;
        return (
          <Group
            key={group.id}
            id={group.id}
            title={group.title}
            lines={group.lines}
            now={now}
            tone={toneOf(group)}
            customChargebacks={customChargebacks}
          />
        );
      })}
    </div>
  );
  return (
    <>
      {unchecked.length > 0 && (
        <Notice tone="warning" className="wt-unchecked">
          Не удалось проверить: {unchecked.join(", ")}. Это не ноль: там может что-то ждать.
        </Notice>
      )}
      {count === 0 ? (
        <p className="wt-none">
          <CircleCheck size={18} strokeWidth={1.75} aria-hidden />
          {onlyTitle !== null ? `В «${onlyTitle}» ничего не ждёт вас` : page !== null ? `На ${page} ничего не ждёт вас` : "Ничего не ждёт вас"}
        </p>
      ) : props.byProduct ? (
        WAITING_PRODUCTS.map((product) => {
          const groups = waiting.filter((group) => group.product === product.id);
          if (groups.length === 0) return null;
          const total = groups.reduce((sum, group) => sum + group.lines.reduce((part, line) => part + (line.weight ?? 1), 0), 0);
          return (
            <section key={product.id} className="wt-product" id={`product-${product.id}`} aria-label={product.title}>
              <h2 className="wt-product__title">
                {product.title}
                <span className="wt-group__count">{total}</span>
              </h2>
              {sheet(groups)}
            </section>
          );
        })
      ) : sheet(waiting)}
      {info && (
        <div className="wt-sheet wt-sheet--info">
          <Group id="info" title={info.title} lines={info.lines} now={now} />
        </div>
      )}
      {others.length > 0 && (
        <Disclosure size="md" className="wt-others" summary={`Ждут других: ${others.length}`} hint="в ваше число не входят">
          <div className="wt-sheet wt-sheet--info">
            <ul className="wt-lines">
              {others.map((line) => <LineRow key={line.key} line={line} now={now} />)}
            </ul>
          </div>
        </Disclosure>
      )}
    </>
  );
}
