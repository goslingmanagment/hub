import { Bell, ChevronDown, Eye, ShieldAlert, SquareCheckBig, Users, type LucideIcon } from "lucide-react";
import { useId, useState } from "react";
import { CONTENTOPS_ORIGIN, WAITING_PRODUCTS, type Matter } from "@agency_hub_core/contracts";
import { addDays } from "@agency_hub_core/look/moscow";
import type { Proposal } from "@agency_hub_core/ui/people/registry";
import { waitedFor } from "@agency_hub_core/ui/waiting/kinds";
import { waitingLineOf, type WaitingContext } from "@agency_hub_core/ui/waiting/WaitingList";
import { formatBusinessDateShort, formatDateTime, formatDayRange } from "@agency_hub_core/look/format";
import { contentopsScreen } from "@/lib/contentops";
import { inboxCount, scheduledAt, SECTION_NAMES, topicOf, topicsOf, type InboxItem, type InboxSection as Section } from "@/lib/ownerInbox";
import { ProposalRow, proposalLines } from "../people/PersonBlocks";

const ICONS: Record<Section, LucideIcon> = {
  risk: ShieldAlert, decision: SquareCheckBig, review: Eye, notice: Bell, team: Users,
};
const OPEN_LABELS: Record<string, string> = {
  "people.proposal_open": "К предложению", "people.login_unlinked": "Проверить вход",
  "people.page_without_access": "Проверить доступ", "people.left_with_access": "Проверить доступ",
  "people.off_team": "Состав команды", "traffic.link_unbound": "Указать источник",
  "page.login_needed": "Восстановить вход", "incident.open": "К сбою",
  "custom.paid_conflict": "К заказу", "custom.overdue_owner": "К заказам",
  "shift.report.gone_counted": "Проверить отчёт", "publication.draft": "К черновику",
  "publication.unknown": "Проверить пост", "question.asked": "К вопросу",
};

/** ContentOps can supply a direct link to the week in the evidence of a plan. */
function weekLink(matter: Matter) {
  const value = matter.evidence.url;
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.origin === CONTENTOPS_ORIGIN && /^\/[^/]+\/plan\/w\/\d{4}-W\d{2}\/?$/.test(url.pathname)
    ? url.origin + url.pathname : null;
}

function scheduleNote({ checked, days }: NonNullable<InboxItem["schedule"]>) {
  const first = days[0]!.date;
  const last = days[days.length - 1]!.date;
  const dates = addDays(first, days.length - 1) === last ? formatDayRange(first, last)
    : days.map(({ date }) => formatBusinessDateShort(date)).join(", ");
  const what = days.every(({ empty }) => empty) ? "Нет постов в очереди" : "Не хватает постов";
  return `${what} на ${dates} · проверка ${formatBusinessDateShort(checked)}`;
}

function sourceLine(item: InboxItem, context: WaitingContext, now: number) {
  const matter = item.matter;
  if (!matter) return {
    title: `Оплачены, но ещё не отданы · ${item.count}`,
    about: ["Проверить, кто отвечает за выдачу"], action: context.link("/workboard/customs", "К заказам"),
  };
  const { kind, evidence } = matter;
  const label = OPEN_LABELS[kind];
  const line = waitingLineOf(matter, !label ? context : {
    ...context, link: (to, text) => context.link(to, text === "Открыть" ? label : text),
  });
  let { title, action } = line;
  const about = line.about.filter((word) => typeof word !== "string" || typeof title !== "string" || !title.includes(word));
  if (item.incident && evidence.incidentKey !== "chatspace_tab:global:signed_out") {
    const incident = item.incident;
    if (incident.incidentKey.endsWith(":balance_low") || incident.incidentKey.endsWith(":collection_stale")) {
      title = topicOf(item);
      for (const page of matter.pageLabels) if (!about.includes(page)) about.unshift(page);
    }
    about.push(`Последний сигнал ${formatDateTime(incident.lastSeenAt, { yearUnlessCurrent: true })}`);
    action = context.link(`/system/failures?page=all&failure=${incident.id}`, "К сбою");
  }
  if (kind === "ledger.check" && typeof evidence.name === "string" && evidence.name) {
    title = topicOf(item);
    action = matter.link ? context.link(matter.link, "К проверке") : null;
  }
  if (kind === "content.week_approve") {
    const plan = weekLink(matter);
    if (plan) {
      title = matter.title.replace(String(evidence.url), "").replace(/[:\s]+$/u, "");
      action = context.externalLink?.("ContentOps", plan, "Открыть план") ??
        <a href={plan} target="_blank" rel="noreferrer" className="wt-go">Открыть план</a>;
    }
    if (item.section === "notice") about.push("Неделя закончилась");
  }
  if (item.schedule) {
    const { page } = item.schedule;
    if (kind === "content.schedule_gap") {
      title = `Проверить расписание ${page}`;
      action = context.link(matter.link ?? contentopsScreen("publications", { page }), "К расписанию");
    }
    about.push(<span className="queue-gap">{scheduleNote(item.schedule)}</span>);
  }
  if (kind === "publication.draft" || kind === "publication.unknown") {
    const at = scheduledAt(matter);
    if (at !== undefined) {
      const date = formatDateTime(new Date(at).toISOString(), { yearUnlessCurrent: true });
      about.push(`${at <= now ? "Планировалось" : "По плану"} ${date} МСК`);
    }
    if (typeof evidence.publicationId === "number") about.push(`№${evidence.publicationId}`);
    if (kind === "publication.draft" && item.section === "notice") {
      title = "Дата публикации прошла";
      for (const page of matter.pageLabels) if (!about.includes(page)) about.unshift(page);
    }
  }
  if (kind === "people.login_unlinked" && typeof evidence.username === "string") {
    title = `Логин ${evidence.username} не привязан к сотруднику`;
  }
  if (kind === "custom.paid_conflict" && typeof evidence.code === "string") {
    title = `Платёж за кастом ${evidence.code} отозван`;
    about.unshift(...matter.pageLabels, "Решите, что делать с заказом");
  }
  if (kind === "custom.overdue_owner" && Array.isArray(evidence.codes)) {
    about.push(evidence.codes.filter((code) => typeof code === "string").slice(0, 5).join(", "));
  }
  // An observer can inspect the original record. Inline decisions belong to its assignee.
  if (!matter.mine) action = matter.link ? context.link(matter.link, "Посмотреть") : null;
  return { title, about, action };
}

function Age({ item, now, grouped = false }: { item: InboxItem; now: number; grouped?: boolean }) {
  const product = item.matter?.kind === "ledger.check" ? "Ledger" : WAITING_PRODUCTS.find((one) => one.id === item.product)?.title;
  return (
    <span className="queue-meta">
      <span>{product}</span>
      {item.since && !item.incident && <time dateTime={item.since}
        title={`${grouped ? "Самая ранняя запись" : "С"} ${formatDateTime(item.since, { yearUnlessCurrent: true })}`}>
        {waitedFor(item.since, now)}
      </time>}
    </span>
  );
}

interface RowContext { now: number; context: WaitingContext; proposals?: readonly Proposal[] | undefined }

/** Only expose a decision after the owner has opened the actual registry proposal. */
function StaffDecision({ item, now, proposals }: { item: InboxItem; now: number; proposals: readonly Proposal[] }) {
  const first = proposals[0]!;
  const label = first.kind === "create" ? "Добавить сотрудника" : item.matter!.title.replace(/^Предложение агента о человеке: /u, "Изменения · ");
  const change = proposals.length > 1 ? `Открытых предложений · ${proposals.length}` : proposalLines(first)[0]?.replace(/^новый человек: /u, "") ?? first.reason;
  return (
    <details className="queue-detail">
      <summary className="queue-row">
        <span className="queue-text">
          <span className="queue-name">{label}</span>
          <span className="queue-note queue-preview">{change}</span>
        </span>
        <Age item={item} now={now} />
        <span className="queue-action">
          <span className="queue-closed">Рассмотреть</span><span className="queue-open">Свернуть</span><ChevronDown size={15} aria-hidden />
        </span>
      </summary>
      <ul className="access-list registry-items">
        {proposals.map((one) => <ProposalRow key={one.id} proposal={one} code={one.personCode} />)}
      </ul>
    </details>
  );
}

function LedgerIssue({ item, now }: { item: InboxItem; now: number }) {
  const { evidence, lastSeenAt } = item.matter!;
  const source = typeof evidence.summary === "string" ? evidence.summary : "";
  // Keep the ledger's values and signs verbatim. Only presentation changes.
  const preview = source
    .replace(/^card:(\d{1,4}): /u, "Карта $1 · ")
    .replace(/, Δ /gu, " · разница ")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/gu,
      (stamp) => Number.isFinite(Date.parse(stamp)) ? `${formatDateTime(stamp, { yearUnlessCurrent: true })} МСК` : stamp);
  return (
    <details className="queue-detail">
      <summary className="queue-row">
        <span className="queue-text">
          <span className="queue-name">{topicOf(item)}</span>
          {preview && <span className="queue-note">{preview}</span>}
        </span>
        <Age item={item} now={now} />
        <span className="queue-action">
          <span className="queue-closed">О проверке</span><span className="queue-open">Свернуть</span><ChevronDown size={15} aria-hidden />
        </span>
      </summary>
      <dl className="queue-facts">
        <div><dt>Проверка в Ledger</dt><dd>{String(evidence.name ?? item.matter!.title)}</dd></div>
        <div><dt>Приоритет</dt><dd>{evidence.severity === "urgent" ? "Срочно" : "Предупреждение"}</dd></div>
        {item.since && <div><dt>Не проходит с</dt><dd>{formatDateTime(item.since, { yearUnlessCurrent: true })}</dd></div>}
        <div><dt>Последняя сверка Hub</dt><dd>{formatDateTime(lastSeenAt, { yearUnlessCurrent: true })}</dd></div>
        {source !== preview && <div className="queue-source"><dt>Исходная запись Ledger</dt><dd>{source}</dd></div>}
      </dl>
    </details>
  );
}

function ItemRow({ item, now, context, proposals }: RowContext & { item: InboxItem }) {
  if (item.matter?.mine && item.matter.kind === "people.proposal_open") {
    const open = proposals?.filter((one) => one.personCode === item.matter!.evidence.code && one.state === "open");
    if (open?.length) return <StaffDecision item={item} now={now} proposals={open} />;
  }
  if (item.matter?.mine && item.matter.kind === "ledger.check" && !item.matter.link) return <LedgerIssue item={item} now={now} />;
  const { title, about, action } = sourceLine(item, context, now);
  const words = about.filter(Boolean);
  return (
    <div className="queue-row">
      <span className="queue-text">
        <span className="queue-name">{title}</span>
        {words.length > 0 && <span className="queue-note">{words.map((word, i) => <span key={i}>{word}</span>)}</span>}
      </span>
      <Age item={item} now={now} />
      {action && <span className="queue-action">{action}</span>}
    </div>
  );
}

function groupSummary(rows: InboxItem[]) {
  const pages = Array.from(new Set(rows.flatMap(({ matter }) => matter?.pageLabels ?? [])));
  const first = rows[0]!;
  const kind = first.matter?.kind;
  const owners = first.section === "team" ? Array.from(new Set(rows.map(({ matter }) => {
    const owner = matter?.owner;
    if (owner?.kind === "user") return owner.displayName || owner.username;
    return owner?.role === "team_lead" ? "Тимлид" : "Команда";
  }))).join(", ") : null;
  const hint = first.incident ? `Последний сигнал ${formatDateTime(first.incident.lastSeenAt, { yearUnlessCurrent: true })}`
    : kind === "publication.unknown" ? "Сверить с площадкой перед повторной публикацией"
    : kind === "publication.draft" && first.section === "notice" ? "Указанное время уже прошло"
    : kind === "chargeback.review" && first.section === "decision" ? "Определить, с кого удержать"
    : kind === "ledger.sale_question" ? "Уточнить, кому засчитать продажу"
    : kind === "sale.dispute" ? "Определить, кому засчитать продажу"
    : null;
  const labels = pages.length > 0 ? pages.slice(0, 3).join(", ") + (pages.length > 3 ? ` и ещё ${pages.length - 3}` : "") : null;
  return [owners, hint, labels].filter(Boolean).join(" · ");
}

function Topic({ title, rows, count, now, context, proposals }: RowContext & { title: string; rows: InboxItem[]; count: number }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const first = rows[0]!;
  // Individual access, staff and urgent checks must be readable without an extra click.
  if (rows.length === 1 || first.section === "risk" || first.matter?.kind === "people.proposal_open") {
    return rows.map((item) => <ItemRow key={item.key} item={item} now={now} context={context} proposals={proposals} />);
  }
  const summary = groupSummary(rows);
  const oldest = rows.reduce((a, b) => (a.since ?? "~") <= (b.since ?? "~") ? a : b);
  return (
    <div className="queue-topic">
      <button type="button" className="queue-row queue-expand" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
        <span className="queue-text">
          <span className="queue-name">{title}</span>
          {summary && <span className="queue-note">{summary}</span>}
        </span>
        <Age item={first.incident ? first : oldest} now={now} grouped />
        <span className="queue-action">{expanded ? "Свернуть" : `Показать ${count}`}<ChevronDown size={15} aria-hidden /></span>
      </button>
      <div id={id} hidden={!expanded} className="queue-children">
        {expanded && rows.map((item) => <ItemRow key={item.key} item={item} now={now} context={context} proposals={proposals} />)}
      </div>
    </div>
  );
}

export function InboxSection({ section, items, now, context, proposals, onShowAll }: RowContext & {
  section: Section; items: InboxItem[]; onShowAll?: (() => void) | undefined;
}) {
  const Icon = ICONS[section];
  if (!items.length) return null;
  return (
    <section className="queue-section" data-section={section} aria-labelledby={`queue-${section}`}>
      <header>
        <Icon size={18} aria-hidden />
        <h2 id={`queue-${section}`}>{SECTION_NAMES[section]}</h2>
        <span className="queue-size">{inboxCount(items)}</span>
        {onShowAll && <button type="button" className="ui-link" onClick={onShowAll}>Всё важное</button>}
      </header>
      <div className="ui-card queue-sheet">
        {topicsOf(items).map(({ key, ...topic }) => <Topic key={key} {...topic} now={now} context={context} proposals={proposals} />)}
      </div>
    </section>
  );
}
