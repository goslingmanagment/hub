import { Link } from "react-router";
import { useSpenderDetail } from "@/screens/fans/data";
import { usePageFanDetail } from "@/shared/fanReads";
import { ChargebackRiskBadge } from "@/screens/fans/parts/ChargebackRiskBadge";
import { ChatPreviewPanel } from "@/screens/fans/parts/ChatPreviewPanel";
import { SpenderTrendPanel } from "@/screens/fans/parts/SpenderTrendPanel";
import { TransactionsPreviewPanel } from "@/screens/fans/parts/TransactionsPreviewPanel";
import { Drawer, EmptyState } from "@agency_hub_core/ui";
import { formatMills } from "@agency_hub_core/look/format";
import { SOURCE_LABELS } from "@agency_hub_core/ui/revenueDisplay";
import { periodColumn } from "../fanWords.js";

export type PanelKind = "chat" | "operations" | "trend";

export function panelKind(value: string | null): PanelKind | null {
  return value === "chat" || value === "operations" || value === "trend" ? value : null;
}

const PANEL_WHAT: Readonly<Record<PanelKind, string>> = {
  chat: "Переписка, последние 25 сообщений",
  operations: "Операции",
  trend: "Траты по дням",
};

export interface PanelFan {
  platformUserId: string;
  name: string;
  platform: string;
  /** The row's own page; null on «Все страницы». */
  pageLabel: string | null;
  conversationId: string | null;
  cardHref: string;
  cardState: unknown;
  windowMills: number | null;
  windowCount: number | null;
  lifetimeMills: number | null;
  breakdown: ReadonlyArray<{ canonicalType: string; creatorNetAmountMills: number }> | null;
}

/**
 * A panel on the right of «Платящие»: the fan's chat, operations or money by day,
 * without losing the list. Its address is `?fan=&show=`. Nothing is written here.
 */
export function FanPanel({ kind, fan, period, owner, onClose }: {
  kind: PanelKind;
  fan: PanelFan;
  period: string;
  owner: boolean;
  onClose: () => void;
}) {
  // «Был чарджбэк» / «Был возврат» (0454): the page's card answers it on a page's row, the platform's money on «Все страницы».
  const onPage = usePageFanDetail(fan.pageLabel ?? "", fan.pageLabel === null ? "" : fan.platformUserId);
  const onPlatform = useSpenderDetail(fan.platform, fan.pageLabel === null ? fan.platformUserId : "", { scope: "agency", platform: fan.platform, period: "lifetime" });
  const risk = fan.pageLabel === null ? onPlatform.data?.chargebackRisk : onPage.data?.chargebackRisk;
  return (
    <Drawer
      open
      onClose={onClose}
      title={fan.name}
      subtitle={<>{PANEL_WHAT[kind]}{fan.pageLabel && <> · <span className="whitespace-nowrap">{fan.pageLabel}</span></>}</>}
      footer={<Link to={fan.cardHref} state={fan.cardState} className="ui-link">Открыть карточку</Link>}
      initialFocus="box"
      // The list beside it stays in use: no veil, and a press there does not close it.
      backdrop={false}
      closeOnOutside={false}
    >
      <div className="fan-panel">
        {risk && <div><ChargebackRiskBadge risk={risk} /></div>}
        {kind === "chat" && (fan.pageLabel && fan.conversationId
          ? <ChatPreviewPanel pageLabel={fan.pageLabel} platformConversationId={fan.conversationId} platform={fan.platform} owner={owner} />
          : <EmptyState compact title="Переписки с этим фаном в Hub нет" />)}
        {kind === "operations" && (
          <>
            <Breakdown period={period} rows={fan.breakdown} />
            <TransactionsPreviewPanel pageLabel={fan.pageLabel} platform={fan.platform} platformUserId={fan.platformUserId} />
          </>
        )}
        {kind === "trend" && (
          <SpenderTrendPanel
            pageLabel={fan.pageLabel}
            platform={fan.platform}
            platformUserId={fan.platformUserId}
            period={period}
            headline={period === "all"
              ? { label: "За всё время", mills: fan.lifetimeMills, count: null }
              : { label: periodColumn(period), mills: fan.windowMills, count: fan.windowCount }}
          />
        )}
      </div>
    </Drawer>
  );
}

/** «За 7 дней: Подписки $47.96 · Чаевые $371.38 · …», the server's sums. */
function Breakdown({ period, rows }: { period: string; rows: PanelFan["breakdown"] }) {
  const shown = (rows ?? []).filter((row) => row.creatorNetAmountMills !== 0);
  if (rows === null || shown.length === 0) return null;
  return (
    <p className="fan-sub">
      {periodColumn(period)}:{" "}
      {shown.map((row, index) => (
        <span key={row.canonicalType}>
          {index > 0 && " · "}
          {SOURCE_LABELS[row.canonicalType] ?? row.canonicalType} <span className="tabular-nums">{formatMills(row.creatorNetAmountMills)}</span>
        </span>
      ))}
    </p>
  );
}
