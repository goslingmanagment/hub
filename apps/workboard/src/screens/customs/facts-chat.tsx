import { ArrowUpRight } from "lucide-react";
import { MessageCircle } from "@agency_hub_core/ui/icons";
import { Link } from "react-router";
import type { CustomBoardOrder } from "@agency_hub_core/contracts";
import { normalizeDmMessageText } from "@agency_hub_core/shared";
import { cx, Skeleton } from "@agency_hub_core/ui";
import { hubErrorStatus } from "@agency_hub_core/ui/hubClient";
import { buildMessagesUrl } from "@agency_hub_core/ui/platformUrls";
import { formatDateTime, formatUsdFromCents } from "@agency_hub_core/look/format";
import { usePageConversationPreview, usePageFanChatPreview, usePageFanDetail } from "@/shared/fanReads";
import { Collapse } from "./facts-motion";
import { tint } from "./facts-steps";
import { initialsOf } from "./facts-words";

type Fan = NonNullable<CustomBoardOrder["fan"]>;

/**
 * Only mounted for an expanded row, never in the extension's frame. The quote and recent messages have different dates.
 * An order can name the chat. A finding asks for the latest chat and messages together, except on OnlyFans
 * where the fan id already identifies the conversation.
 */
export function FanChatLink({ fan, page, chat: said, preview = false, after }: {
  fan: Fan; page: string; chat?: string | null | undefined; preview?: boolean; after?: string | null | undefined;
}) {
  const { platform, fanRef } = fan;
  const asked = said === undefined && platform !== "onlyfans";
  const byFan = preview && asked;
  const recent = usePageFanChatPreview(page, byFan ? fanRef : null);
  // If messages fail, keep the direct link obtainable from the card. Do not retry denied reads.
  const status = recent.isError ? hubErrorStatus(recent.error) : null;
  const linkOnly = byFan && recent.isError && (status === null || status >= 500);
  const detail = usePageFanDetail(page, asked && (!preview || linkOnly) ? fanRef : "");
  const lookup = byFan && !linkOnly ? recent : detail;
  const found = lookup.isError ? null : lookup.data?.conversationRef ?? null;
  const id = asked ? found : said ?? (platform === "onlyfans" ? fanRef : null);
  const byId = usePageConversationPreview(page, preview && !byFan ? id : null, { limit: 6 });
  const chat = byFan ? recent : byId;
  const messages = chat.isError ? undefined : chat.data?.messages.filter((message) => !after || Date.parse(message.createdAt) > Date.parse(after));
  const url = platform === "fansly" || platform === "onlyfans" ? buildMessagesUrl(platform, id) : null;
  const card = `/fans/${encodeURIComponent(page)}/${encodeURIComponent(platform)}/${encodeURIComponent(fanRef)}`;
  const resolving = lookup.isLoading;
  const showPreview = Boolean(preview && status !== 404 && (chat.isError || (!resolving && id && !(after && messages?.length === 0))));
  if (!preview && resolving) return <Skeleton width={112} height={18} />;
  return (
    <>
      {preview && (
        <Collapse open={showPreview} contentKey={chat.isPending ? "loading" : "ready"} className="cf-chat-wrap">
          <div className="cf-chat">
            <small className="cf-muted">{after ? "После этого в чате" : "Последние сообщения в Hub"}</small>
            {chat.isPending ? <Skeleton height={48} />
              : chat.isError ? <small>Не удалось загрузить переписку</small>
              : !messages?.length ? <small>Нет доступных сообщений</small>
              : messages.map((msg) => (
                <div key={msg.platformMessageId} className={msg.senderRole === "model" ? "cf-msg cf-msg--model" : "cf-msg"}>
                  {msg.senderRole === "system" && <small>Системное сообщение</small>}
                  {msg.senderRole === "unknown" && <small>Автор не определён</small>}
                  {normalizeDmMessageText(msg.content) || "Без текста"}
                  {msg.totalTipAmountCents > 0 && <b> {formatUsdFromCents(msg.totalTipAmountCents)}</b>}
                  <small>{formatDateTime(msg.createdAt, { yearUnlessCurrent: true })}</small>
                </div>
              ))}
          </div>
        </Collapse>
      )}
      {resolving ? <Skeleton width={112} height={18} /> : (
        <span className="cf-chat-link">
          <MessageCircle size={16} aria-hidden />
          {url ? <a href={url} className="cf-tg" target="_blank" rel="noreferrer">Весь чат <ArrowUpRight /></a>
            : <Link className="cf-tg" to={card}>Карточка фана</Link>}
        </span>
      )}
    </>
  );
}

export function FanLabel({ name, code, info, model }: { name: string; code?: string; info: string; model: string | null }) {
  return (
    <div className="cf-fan">
      <span className={cx("cf-ava", tint(model))} aria-hidden>{initialsOf(name) || "?"}</span>
      <div className="cf-fan__t">
        <div><b>{name}</b>{code && <i>{code}</i>}</div>
        <small>{info}</small>
      </div>
    </div>
  );
}
