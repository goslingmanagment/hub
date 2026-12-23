import { useQuery } from "@tanstack/react-query";
import { useEffect, useReducer, type ReactNode } from "react";
import { Badge, Disclosure, Skeleton, Tooltip } from "@agency_hub_core/ui";
import type { LiveShift, ShiftLivePaidItem, ShiftLivePpvItem, ShiftLiveWaitingItem } from "@agency_hub_core/contracts";
import { resolveExternalLink, type ExternalLinkPlatform } from "@agency_hub_core/ui/console/platformUrls";
import { formatTimeOfDay } from "@agency_hub_core/ui/format";
import { ruPlural } from "@agency_hub_core/ui/plural";
import { waitText } from "@agency_hub_core/ui/shiftReview";
import { kernel } from "@/shared/hub";
import { useLivePollInterval } from "@/shared/live";
import "./shift-live.css";

/**
 * «Сейчас» of the person's own shift going on (`accountShiftLive`, PR-H5): who waits for them at this minute, in the
 * owner's order: what the shift lacks to count (M4), the pages whose data is late, the fans who paid and wait (M2), the
 * fans waiting over 20 minutes (M3), the PPVs without a follow-up (M1), and the pace of replies (M5). Nothing waits:
 * «Сейчас никто не ждёт», the pace beside it. «Моя смена» on «Сегодня» shows it whole, with the fans when the session may
 * name them; the going card of «Мои смены» a line of its marks.
 *
 * Asked each minute while a shift goes on (with the live channel: when something of it changes), never otherwise; a poll that failed keeps the last answer for
 * LIVE_KEEP_MS with the time it is of, then says it did not come (a timer of its own: failed polls after the first
 * notify nothing new).
 */

const MINUTE = 60_000;
/** A failed poll keeps the last answer this long. */
const LIVE_KEEP_MS = 5 * MINUTE;

/** The live read, asked only while a shift goes on: «Сегодня» and «Мои смены» share it. */
export function useShiftLive(hasOngoing: boolean) {
  return useQuery({
    queryKey: ["shift-live"],
    queryFn: ({ signal }) => kernel.accountShiftLive({ signal }),
    enabled: hasOngoing,
    staleTime: 30_000,
    refetchInterval: useLivePollInterval(MINUTE),
    refetchIntervalInBackground: false,
  });
}

/**
 * The person's live shift of this row: by its key (`<login>:<start>`, two logins' shifts of one start are two), none
 * when the answer has no shift of that key; without a key, by its start, else the first going on.
 */
function pickShift(shifts: readonly LiveShift[], shiftKey: string | undefined, startedAt: string | undefined): LiveShift | null {
  if (shiftKey !== undefined) return shifts.find((shift) => shift.key === shiftKey) ?? null;
  if (startedAt === undefined) return shifts[0] ?? null;
  const at = Date.parse(startedAt);
  return shifts.find((shift) => Date.parse(shift.startedAt) === at) ?? null;
}

/** The live block of a shift going on; nothing for a shift that is over. */
export function ShiftLive({ hasOngoing, shiftKey, startedAt, compact = false, simple = false }: {
  hasOngoing: boolean;
  /** The row's key (`shiftRowKey`): the live shift of that login and start. */
  shiftKey?: string | undefined;
  startedAt?: string | undefined;
  compact?: boolean;
  simple?: boolean;
}) {
  const live = useShiftLive(hasOngoing);
  const [, expire] = useReducer((tick: number) => tick + 1, 0);
  // A failed poll's kept answer goes when LIVE_KEEP_MS since it came is over, whether or not anything else draws again.
  const keptUntil = live.isError && live.data !== undefined ? live.dataUpdatedAt + LIVE_KEEP_MS : null;
  useEffect(() => {
    if (keptUntil === null) return undefined;
    const timer = setTimeout(expire, Math.max(0, keptUntil - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [keptUntil]);
  if (!hasOngoing) return null;
  if (live.isPending) return compact ? null : <Skeleton height={64} radius={8} />;
  const kept = live.data !== undefined && (keptUntil === null || Date.now() <= keptUntil);
  if (!kept || live.data === undefined) {
    return compact ? null : <p className="ui-muted shl-note">Живые числа не пришли. Спросим Hub снова через минуту.</p>;
  }
  const shift = pickShift(live.data.shifts, shiftKey, startedAt);
  if (shift === null) return null;
  const asOf = live.isError ? formatTimeOfDay(live.dataUpdatedAt) : null;
  return <ShiftLiveView shift={shift} compact={compact} simple={simple} asOf={asOf} />;
}

const minutesText = (minutes: number) => `${minutes} мин`;

/** M4 in words: «ещё 25 мин работы и 12 сообщений». */
function thresholdWords(threshold: NonNullable<LiveShift["threshold"]>): string {
  const parts = [
    threshold.leftMinutes > 0 ? `${minutesText(threshold.leftMinutes)} работы` : null,
    threshold.leftMessages > 0 ? `${threshold.leftMessages} ${ruPlural(threshold.leftMessages, "сообщение", "сообщения", "сообщений")}` : null,
  ].filter((part): part is string => part !== null);
  return `ещё ${parts.join(" и ")}`;
}

/** Nothing waits for the person: no alarm in any block (a fan who wrote again waits too, under 20 minutes as well). */
export function shiftLiveCalm(shift: LiveShift): boolean {
  return shift.threshold === null && shift.stalePages.length === 0 && shift.paid.count === 0
    && shift.waiting.over === 0 && shift.waiting.cameBack === 0 && shift.ppv.count === 0;
}

function paceWords(pace: LiveShift["pace"]): string | null {
  if (pace.shiftReplies === 0) return null;
  const hour = pace.hourMedianSeconds === null ? "за час ответов нет" : `за час ${waitText(pace.hourMedianSeconds)} (${pace.hourReplies})`;
  const shift = pace.shiftMedianSeconds === null ? "" : `, за смену ${waitText(pace.shiftMedianSeconds)} (${pace.shiftReplies})`;
  return `Ответ, медиана: ${hour}${shift}`;
}

/** A fan of an item: the name opens the chat on its site in a new tab, the page beside it. */
function FanChat({ item }: { item: { pageLabel: string; platform: string; conversationRef: string; fanName: string | null } }) {
  const link = resolveExternalLink(item.platform as ExternalLinkPlatform, { platformConversationId: item.conversationRef });
  const name = item.fanName ?? "фан без имени";
  return (
    <span className="shl-fan">
      {link === null ? <span>{name}</span> : <a className="wt-link" href={link.url} target="_blank" rel="noreferrer">{name}</a>}
      <span className="ui-muted"> · {item.pageLabel}</span>
    </span>
  );
}

function Items<T extends { pageLabel: string; conversationRef: string }>({ items, render }: { items: readonly T[] | undefined; render: (item: T) => ReactNode }) {
  if (items === undefined || items.length === 0) return null;
  return <ul className="shl-items">{items.map((item) => <li key={`${item.pageLabel}:${item.conversationRef}`}>{render(item)}</li>)}</ul>;
}

/** One block's line: what, how many, the details, and which fans (a full session). */
function Line({ tone, title, hint, facts, children, fold }: { fold?: boolean; tone: "warning" | "danger" | "info"; title: ReactNode; hint: string; facts?: readonly (string | null)[]; children?: ReactNode }) {
  const shown = (facts ?? []).filter((fact): fact is string => fact !== null);
  const className = `shl-line shl-line--${tone}`;
  const details = shown.length > 0 && <span className="shl-line__facts">{shown.join(" · ")}</span>;
  const head = (
    <span className="shl-line__head">
      <Tooltip content={hint} align="start"><span className="shl-line__title">{title}</span></Tooltip>
      {!fold && details}
    </span>
  );
  return fold
    ? <Disclosure className={className} summary={head}>{details}{children}</Disclosure>
    : <div className={className}>{head}{children}</div>;
}

const paidKind = (item: ShiftLivePaidItem) => (item.kind === "ppv" ? "купил PPV" : "оставил чаевые");

/** The live shift, drawn: the whole block, or (`compact`) a line of its marks. */
export function ShiftLiveView({ shift, compact = false, simple = false, asOf = null }: { shift: LiveShift; compact?: boolean; simple?: boolean; asOf?: string | null }) {
  const note = asOf === null ? null : <span className="shl-asof">данные на {asOf}</span>;
  const pace = simple ? null : paceWords(shift.pace);
  if (compact) {
    const marks: Array<{ tone: "warning" | "danger" | "info"; words: string }> = [];
    if (shift.threshold !== null) marks.push({ tone: "info", words: `до автоматического зачёта ${thresholdWords(shift.threshold)}` });
    for (const page of shift.stalePages) marks.push({ tone: "warning", words: `${page.pageLabel}: данные опаздывают на ${minutesText(page.lagMinutes)}` });
    if (shift.paid.count > 0) marks.push({ tone: "danger", words: `оплатили и ждут: ${shift.paid.count}` });
    if (shift.waiting.over > 0) marks.push({ tone: "warning", words: `ждут больше 20 мин: ${shift.waiting.over}` });
    else if (shift.waiting.cameBack > 0) marks.push({ tone: "warning", words: `написали снова: ${shift.waiting.cameBack}` });
    if (shift.ppv.count > 0) marks.push({ tone: "warning", words: `PPV без добивки: ${shift.ppv.count}` });
    return (
      <div className="shl-compact" aria-label="Сейчас">
        {marks.length === 0 ? <Badge tone="success" bare>Сейчас никто не ждёт</Badge> : marks.map((mark) => <Badge key={mark.words} tone={mark.tone} bare>{mark.words}</Badge>)}
        {shift.pace.hourMedianSeconds !== null && <span className="shl-compact__pace">ответ за час {waitText(shift.pace.hourMedianSeconds)}</span>}
        {note}
      </div>
    );
  }

  if (shiftLiveCalm(shift)) {
    if (simple) return note;
    return (
      <div className="shl" aria-label="Сейчас">
        <p className="shl-calm"><Badge tone="success" bare>Сейчас никто не ждёт</Badge>{pace !== null && <span className="ui-muted">{pace}</span>}</p>
        {note}
      </div>
    );
  }

  const { ppv, paid, waiting } = shift;
  return (
    <div className="shl" aria-label="Сейчас">
      {shift.threshold !== null && (
        <Line tone="info" title={`${simple ? "До автозачёта" : "До автоматического зачёта смены осталось"} ${thresholdWords(shift.threshold)}`}
          hint="Заканчиваете раньше? Сдайте отчёт, и короткая смена сохранится." />
      )}
      {shift.stalePages.map((page) => (
        <Line key={page.pageLabel} tone="warning" title={`${page.pageLabel}: данные опаздывают на ${minutesText(page.lagMinutes)}`}
          hint="Hub получает события этой страницы с задержкой: числа ниже по ней могут отставать." />
      ))}
      {paid.count > 0 && (
        <Line fold={simple && !!paid.items?.length} tone="danger" title={`Оплатили и ждут ответа: ${paid.count}`} hint="Фан купил PPV или оставил чаевые больше 10 минут назад, а ему с тех пор никто не написал."
          facts={[`дольше всех ${waitText(paid.oldestSeconds)}`]}>
          <Items items={paid.items} render={(item: ShiftLivePaidItem) => <><FanChat item={item} /> <span className="ui-muted">{paidKind(item)} {waitText(item.waitingSeconds)} назад</span></>} />
        </Line>
      )}
      {(waiting.over > 0 || waiting.cameBack > 0) && (
        <Line fold={simple && !!waiting.items?.length} tone="warning" title={waiting.over > 0 ? `Ждут больше 20 минут: ${waiting.over}` : `Написали снова: ${waiting.cameBack}`}
          hint="Ваши фаны, которые написали и ждут ответа дольше 20 минут. «Написали снова»: фан замолчал на 15 минут и больше, потом написал ещё."
          facts={[`дольше всех ${waitText(waiting.oldestSeconds)}`, waiting.over > 0 && waiting.cameBack > 0 ? `написали снова: ${waiting.cameBack}` : null]}>
          <Items items={waiting.items} render={(item: ShiftLiveWaitingItem) => (
            <><FanChat item={item} /> <span className="ui-muted">ждёт {waitText(item.waitingSeconds)}{item.cameBack ? ", написал снова" : ""}</span></>
          )} />
        </Line>
      )}
      {ppv.count > 0 && (
        <Line fold={simple && !!ppv.items?.length} tone="warning" title={`PPV без добивки: ${ppv.count} в ${ppv.chats} ${ruPlural(ppv.chats, "чате", "чатах", "чатах")}`}
          hint="Ваши PPV этой смены, которые не купили и после которых час и больше никто не написал фану ни слова."
          facts={[
            `дольше всех ${waitText(ppv.oldestSeconds)}`,
            ppv.fanActive > 0 ? `фан на связи: ${ppv.fanActive}` : null,
            ppv.twoInRowChats > 0 ? `два PPV подряд: ${ppv.twoInRowChats}` : null,
          ]}>
          <Items items={ppv.items} render={(item: ShiftLivePpvItem) => (
            <>
              <FanChat item={item} />{" "}
              <span className="ui-muted">
                {item.ppvs} PPV, {waitText(item.oldestSeconds)}
                {item.fanOnline === true ? ", онлайн" : ""}{item.fanWrote ? ", написал после" : ""}{item.twoInRow ? ", два подряд" : ""}
              </span>
            </>
          )} />
        </Line>
      )}
      {pace !== null && <p className="shl-pace ui-muted">{pace}</p>}
      {note}
    </div>
  );
}
