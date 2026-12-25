import { useEffect, useRef } from "react";
import type { PageConversationPreviewResponse } from "@agency_hub_core/contracts";
import { normalizeDmMessageText } from "@agency_hub_core/shared";
import { usePageConversationPreview } from "@/shared/fanReads";
import { EmptyState, ErrorState, Notice, Skeleton, cx } from "@agency_hub_core/ui";
import { pathSegment } from "@agency_hub_core/ui/path";
import { hubEntryHref } from "@agency_hub_core/ui/sites";
import { formatDateTime, formatUsdFromCents } from "@agency_hub_core/look/format";

interface ChatPreviewPanelProps {
  pageLabel: string;
  platformConversationId: string;
  /** An OnlyFans chat comes from the ChatSpace feed: the login, pause and reading branches speak of the API, not of it. */
  platform?: string | undefined;
  /** The owner gets «Войти в Fansly» beside «войдите». */
  owner?: boolean | undefined;
}

type PreviewMessage = PageConversationPreviewResponse["messages"][number];
type ChatAccess = NonNullable<PageConversationPreviewResponse["conversation"]["chatAccess"]>;

const PREVIEW_LOADING_STATES = new Set(["syncing", "catching_up", "retrying", "setup"]);

/** Why the chat is gone, as far as Hub can tell (owner's choice, arena
 *  "vanished chat" plan §8 (a)): a guess says "probably". */
const CHAT_ACCESS_CAUSE_COPY: Record<ChatAccess["cause"], string> = {
  unchecked: "Фан удалил аккаунт или заблокировал страницу.",
  probably_blocked: "Аккаунт фана существует — скорее всего, он заблокировал страницу.",
  probably_deleted: "Аккаунт фана не найден на Fansly — скорее всего, он удалён.",
};

/** The chat's banner: only an established episode has one — a chat that is
 *  still being refused may well answer on the next read. */
function ChatAccessNotice({ chatAccess, showsSocketMessages }: { chatAccess: ChatAccess | undefined; showsSocketMessages: boolean }) {
  if (chatAccess?.state !== "established") {
    return null;
  }

  return (
    <Notice tone="warning" title="Fansly больше не отдаёт этот чат странице.">
      <p>
        {CHAT_ACCESS_CAUSE_COPY[chatAccess.cause]}
        {showsSocketMessages && " Новые сообщения ещё приходят в реальном времени, но Fansly их не подтверждает."}
      </p>
      <p>С {formatDateTime(chatAccess.openedAt, { yearUnlessCurrent: true })}</p>
      {chatAccess.ownerNote && <p className="whitespace-pre-wrap break-words">Заметка владельца: {chatAccess.ownerNote}</p>}
    </Notice>
  );
}

/** A message only the page's socket delivered: Hub has no copy from Fansly's
 *  API, so its text, sender and time are provisional. */
function SocketMessageMark({ message }: { message: PreviewMessage }) {
  if (message.source !== "live") {
    return null;
  }

  return (
    <span
      className="fan-chat__mark"
      title={message.apiUnavailable
        ? "Этот чат исключён из сбора сообщений, поэтому Fansly никогда не подтвердит это сообщение."
        : "Сообщение пришло в реальном времени; Fansly его ещё не подтвердил."}
    >
      {message.apiUnavailable ? "Не будет подтверждено" : "Не подтверждено"}
    </span>
  );
}

/** On OnlyFans the login, pause and reading signs speak of the switched-off API, not of the feed. */
function syncSigns(data: PageConversationPreviewResponse, platform: string | undefined) {
  const api = platform !== "onlyfans";
  return {
    login: api && data.messageSyncUx.requiresAction,
    paused: api && data.messageSyncUx.state === "off",
    attention: api && data.messageSyncUx.state === "attention",
  };
}

function getEmptyPreviewCopy(data: PageConversationPreviewResponse, platform: string | undefined) {
  const previewLoading = data.conversation.messageCoverageStatus === "pending_backfill" ||
    PREVIEW_LOADING_STATES.has(data.messageSyncUx.state);
  const previewCapped = data.conversation.messageCoverageStatus === "partial_window";
  const previewExcluded = data.conversation.messageSyncEligibility === "excluded";
  const unresolvedIdentity = data.conversation.messageSyncEligibility === "unresolved_identity";

  const signs = syncSigns(data, platform);
  if (signs.login) {
    return {
      headline: "Войдите в Fansly, чтобы загрузить переписку.",
      detail: "Новые сообщения появятся после входа.",
      login: true,
    };
  }

  if (signs.paused) {
    return {
      headline: "Сбор переписки этой страницы на паузе.",
      detail: "Превью останется неполным, пока сбор не возобновится.",
    };
  }

  if (signs.attention) {
    return {
      headline: "Переписка сейчас может быть неполной.",
      detail: "Сбор сообщений не читается: после починки превью обновится.",
    };
  }

  if (previewExcluded) {
    return {
      headline: "Превью переписки для этого фана недоступно.",
      detail: "Этот чат исключён из сбора сообщений на этой странице.",
    };
  }

  if (unresolvedIdentity) {
    return {
      headline: "Превью ждёт, пока Hub определит фана.",
      detail: "Когда фан будет найден, загрузка сообщений продолжится.",
    };
  }

  if (previewCapped) {
    return {
      headline: "В превью только последние 25 сохранённых сообщений.",
      detail: "Более ранних сообщений этого чата в Hub нет.",
    };
  }

  if (previewLoading) {
    return {
      headline: "Переписка ещё загружается.",
      detail: "Превью заполнится само, когда придут сообщения.",
    };
  }

  return {
    headline: "Сообщений нет.",
    detail: null,
  };
}

type EmptyCopy = { headline: string; detail: string | null; login?: boolean };

function getPreviewFooterText(data: PageConversationPreviewResponse, platform: string | undefined) {
  const previewLoading = data.conversation.messageCoverageStatus === "pending_backfill" ||
    PREVIEW_LOADING_STATES.has(data.messageSyncUx.state);
  const signs = syncSigns(data, platform);

  if (signs.login) {
    return "Войдите в Fansly, чтобы переписка не отставала.";
  }

  if (signs.paused) {
    return "Сбор переписки этой страницы на паузе.";
  }

  if (signs.attention) {
    return "Превью может отставать, пока сбор сообщений не восстановится.";
  }

  if (data.conversation.messageSyncEligibility === "excluded") {
    return "Этот чат исключён из сбора сообщений.";
  }

  if (data.conversation.messageSyncEligibility === "unresolved_identity") {
    return "Превью неполное, пока Hub не определит фана.";
  }

  if (data.conversation.messageCoverageStatus === "partial_window") {
    return "Показаны только последние 25 сохранённых сообщений.";
  }

  if (previewLoading) {
    return "Превью может быть неполным, пока переписка загружается.";
  }

  return null;
}

/** The chat on its way: as high as its window of messages (`.fan-chat__messages`). */
export function ChatSkeleton() {
  return (
    <div className="fan-chat fan-chat--wait" aria-busy="true">
      {[62, 48, 70, 40, 55, 64, 44, 58].map((width, index) => (
        <div key={index} className={cx("fan-chat__row", index % 2 === 1 && "fan-chat__row--model")}><Skeleton width={`${width}%`} height={40} /></div>
      ))}
    </div>
  );
}

export function ChatPreviewPanel({ pageLabel, platformConversationId, platform, owner = false }: ChatPreviewPanelProps) {
  const {
    data,
    isError,
    isLoading,
    refetch,
  } = usePageConversationPreview(pageLabel, platformConversationId, { limit: 25 });
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const hasAutoScrolledRef = useRef(false);

  useEffect(() => {
    hasAutoScrolledRef.current = false;
  }, [platformConversationId]);

  useEffect(() => {
    if (!data || data.messages.length === 0 || hasAutoScrolledRef.current) {
      return;
    }

    const container = messagesContainerRef.current;
    if (!container) {
      return;
    }

    container.scrollTop = container.scrollHeight;
    hasAutoScrolledRef.current = true;
  }, [platformConversationId, data?.messages.length]);

  const loginLink = owner && platform !== "onlyfans"
    // The page's login is Hub's screen (Настройки → Модели и страницы): on the console's name, signed in on the way.
    ? <a href={hubEntryHref(window.location.origin, `/settings/pages/${pathSegment(pageLabel)}/login`)} className="ui-btn ui-btn--sm">Войти в Fansly</a>
    : null;

  if (isLoading) {
    return <ChatSkeleton />;
  }

  if (isError && !data) {
    return <ErrorState compact onRetry={refetch} />;
  }

  if (!data || data.messages.length === 0) {
    const emptyState: EmptyCopy = data ? getEmptyPreviewCopy(data, platform) : { headline: "Сообщений нет.", detail: null };

    return (
      <div className="fan-chat">
        <ChatAccessNotice chatAccess={data?.conversation.chatAccess} showsSocketMessages={false} />
        <EmptyState compact title={emptyState.headline} action={emptyState.login && loginLink ? loginLink : undefined}>{emptyState.detail ?? undefined}</EmptyState>
      </div>
    );
  }

  const footerText = getPreviewFooterText(data, platform);
  const footerLogin = syncSigns(data, platform).login ? loginLink : null;

  return (
    <div className="fan-chat">
      <ChatAccessNotice
        chatAccess={data.conversation.chatAccess}
        showsSocketMessages={data.messages.some((msg) => msg.source === "live")}
      />
      <div ref={messagesContainerRef} className="fan-chat__messages">
        {data.messages.map((msg: PreviewMessage) => {
          const isModel = msg.senderRole === "model";
          return (
            <div key={msg.platformMessageId} className={cx("fan-chat__row", isModel && "fan-chat__row--model")}>
              <div className="fan-chat__bubble">
                <p className="whitespace-pre-wrap break-words">{normalizeDmMessageText(msg.content)}</p>
                <div className="fan-chat__meta">
                  <span>{formatDateTime(msg.createdAt, { yearUnlessCurrent: true })}</span>
                  {msg.totalTipAmountCents > 0 && (
                    <span className="fan-strong">Чаевые {formatUsdFromCents(msg.totalTipAmountCents)}</span>
                  )}
                  <SocketMessageMark message={msg} />
                </div>
              </div>
            </div>
          );
        })}
      </div>
      {footerText && <p className="fan-chat__foot">{footerText}{footerLogin}</p>}
    </div>
  );
}
