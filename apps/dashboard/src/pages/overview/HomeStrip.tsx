import { ArrowUpRight, CircleHelp, ShieldAlert, SquareCheckBig } from "lucide-react";
import { CircleCheck } from "@agency_hub_core/ui/icons";
import { Link } from "react-router";
import { useOwnerInbox } from "@/api/ownerInbox";
import { ALL_PAGES_PARAM } from "@agency_hub_core/ui/pageParam";
import { inboxCount, SECTION_NAMES, topicsOf, type InboxItem } from "@/lib/ownerInbox";

const INBOX = `/waiting?page=${ALL_PAGES_PARAM}`;

function shortTitle(item: InboxItem, fallback: string, count: number) {
  switch (item.matter?.kind) {
    case "ledger.check":
      if (item.matter.evidence.check === "card_anchors") return "Сверка карт";
      if (item.matter.evidence.check === "bybit_cash") return "Касса Bybit";
      return fallback;
    case "incident.open":
      if (item.matter.evidence.incidentKind === "ofapi_platform_notice" && item.matter.pageLabels.length === 1) {
        return `Письмо OnlyFans (${item.matter.pageLabels[0]})`;
      }
      return fallback;
    case "content.week_approve":
      if (count > 1) return "Планы на неделю";
      return item.matter.pageLabels.length === 1 ? `План недели для ${item.matter.pageLabels[0]}` : "План недели";
    case "people.proposal_open": return "Сотрудники";
    case "send.held": return "Отправки без отчёта";
    case "people.login_unlinked": return "Вход без сотрудника";
    case "people.page_without_access": return "Доступ к странице";
    case "ledger.sale_question": return "Чья продажа";
    case "chargeback.review": return "Вычеты";
    case "sale.dispute": return "Споры";
    default: return fallback;
  }
}

function Preview({ items, section }: { items: InboxItem[]; section: "risk" | "decision" }) {
  const part = items.filter((item) => item.section === section);
  if (!part.length) return null;
  const groups = topicsOf(part);
  const total = inboxCount(part);
  const visible = groups.slice(0, 3);
  const titles = visible.map(({ title, rows, count }) =>
    shortTitle(rows[0]!, title, count) + (count > 1 ? ` (${count})` : ""));
  const rest = total - visible.reduce((sum, group) => sum + group.count, 0);
  if (rest > 0) titles.push(`ещё ${rest}`);
  const Icon = section === "risk" ? ShieldAlert : SquareCheckBig;
  return (
    <Link to={`${INBOX}&view=${section}`} className="inbox-preview" data-section={section}>
      <span className="inbox-symbol"><Icon size={18} aria-hidden /></span>
      <span>
        <b>{SECTION_NAMES[section]} <span>{total}</span></b>
        <span className="inbox-example" title={groups.map((group) => group.title).join(" · ")}>{titles.join(" · ")}</span>
      </span>
    </Link>
  );
}

/** Only the matters in the owner's first tab, independent of the revenue period. */
export function HomeStrip() {
  const { count, items, pending, unknown } = useOwnerInbox();
  return (
    <aside className="ui-card owner-inbox" aria-label="Ждут вас">
      <Link to={INBOX} className="inbox-title">
        <h2 className="ui-card__title">Ждут вас</h2>
        {(count > 0 || unknown) && <span className="hub-count">{count || ""}{unknown && "?"}</span>}
        <ArrowUpRight size={16} aria-hidden />
      </Link>
      {count > 0 ? (
        <>
          <Preview items={items} section="risk" />
          <Preview items={items} section="decision" />
        </>
      ) : (
        <div className="inbox-quiet" role="status">
          {pending ? "Проверяем…" : unknown ? <><CircleHelp size={17} />Часть данных недоступна</> : <><CircleCheck size={17} />Важных задач нет</>}
          {items.some((item) => item.section === "review") && <Link to={`${INBOX}&view=review`}>На контроле</Link>}
        </div>
      )}
    </aside>
  );
}
