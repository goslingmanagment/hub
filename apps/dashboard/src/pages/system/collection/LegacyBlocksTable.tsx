import { Fragment, useState } from "react";
import type { SyncBlocksPage, SyncBlockStatus } from "@agency_hub_core/contracts";
import { useAdminSyncBlockPause, useAdminSyncBlockReset, useAdminSyncBlockResume, useAdminSyncBlockTrigger } from "@/api/adminSync";
import { Card, Confirm, Disclosure, Menu, type MenuAction, StatusBadge, toast } from "@agency_hub_core/ui";
import { toastError } from "@agency_hub_core/ui/settingsFeedback";
import { COLLECTION_STATUS, OFAPI_OFF_REASON, type OfapiStatus, type StatusWord } from "@agency_hub_core/ui/statusWords";
import { SyncBlockProgress } from "@/pages/settings/sync/SyncBlockRow";
import { getSyncBlockActionPresentation } from "@/pages/settings/sync/SyncBlockActions";
import {
  formatAttemptsLine,
  formatBlockSummary,
  formatCadence,
  formatNextTime,
  formatSubstreamStateLabel,
  getBlockDescription,
  getBlockLabel,
  getBlockOrder,
  getDependencyWaitDetail,
  getReasonSummary,
  getServerReasonText,
  syncResetConfirmText,
  type SyncBlockKey,
} from "@/pages/settings/sync/syncBlockDisplay";
import { SYNC_LEVER_LABELS, syncStreamLabel } from "@/pages/settings/sync/syncVocabulary";
import { MomentCell, momentOr, RowChevron } from "../shared.js";

/** An OnlyFans block in the one vocabulary (design/screens/system.md §3.2). Null: «Недоступно», plain text. */
function legacyWord(block: SyncBlockStatus, ofapi: OfapiStatus): StatusWord | null {
  if (ofapi === "off") return COLLECTION_STATUS.ofapiOff;
  if (ofapi === "unknown") return COLLECTION_STATUS.unknown;
  switch (block.state) {
    case "not_started": return COLLECTION_STATUS.setup;
    case "scheduled": return block.succeededAt === null ? COLLECTION_STATUS.setup : COLLECTION_STATUS.healthy;
    case "backfilling": return COLLECTION_STATUS.catching_up;
    case "up_to_date":
    case "syncing": return COLLECTION_STATUS.healthy;
    case "retrying":
    case "delayed": return COLLECTION_STATUS.delayed;
    case "failed": return COLLECTION_STATUS.attention;
    case "paused": return COLLECTION_STATUS.paused;
    default: return null;
  }
}

const LEVERS = {
  trigger: { done: "обновление поставлено в очередь", failed: "Не удалось запустить обновление" },
  pause: { done: "на паузе", failed: "Не удалось поставить на паузу" },
  resume: { done: "пауза снята", failed: "Не удалось снять паузу" },
  reset: { done: "сброшено, загрузка начнётся заново", failed: "Не удалось сбросить" },
};

/** The levers of an OnlyFans block, behind «…». The requests are the old screen's; «Обновить сейчас» now asks first: it spends credits. */
function LegacyLevers({ pageLabel, block, blocked }: { pageLabel: string; block: SyncBlockStatus; blocked: string | null }) {
  const [confirm, setConfirm] = useState<"trigger" | "reset" | null>(null);
  const mutations = {
    trigger: useAdminSyncBlockTrigger(),
    pause: useAdminSyncBlockPause(),
    resume: useAdminSyncBlockResume(),
    reset: useAdminSyncBlockReset(),
  };
  const pending = Object.values(mutations).some((mutation) => mutation.isPending);
  const blockKey = block.block as SyncBlockKey;
  const label = getBlockLabel(blockKey);
  if (block.state === "not_available") return null;

  async function run(action: keyof typeof LEVERS) {
    try {
      await mutations[action].mutateAsync({ pageLabel, block: blockKey });
      toast.success(`${label}: ${LEVERS[action].done}`);
    } catch {
      toastError(LEVERS[action].failed);
    }
    setConfirm(null);
  }

  const shown = getSyncBlockActionPresentation(block);
  const disabled = blocked !== null || pending;
  const title = blocked ?? undefined;
  const items: MenuAction[] = [];
  if (shown.showTrigger) {
    const busy = block.state === "syncing" || block.state === "backfilling";
    items.push({ label: SYNC_LEVER_LABELS.trigger, onSelect: () => setConfirm("trigger"), disabled: disabled || busy, title, note: title });
  }
  if (shown.showPause) items.push({ label: SYNC_LEVER_LABELS.pause, onSelect: () => void run("pause"), disabled, title });
  if (shown.showResume) items.push({ label: shown.resumeLabel, onSelect: () => void run("resume"), disabled, title });
  // The server always refuses a reset of «Сообщения»: it would erase every message of the page.
  if (shown.showReset && block.block !== "messages_history") {
    items.push({ label: shown.resetLabel, onSelect: () => setConfirm("reset"), disabled, title, danger: true });
  }
  if (items.length === 0) return null;

  return (
    <div className="sys-actions-inner">
      <Menu label={`Ещё: ${label}`} items={items} />
      {confirm === "trigger" && (
        <Confirm
          title={`Обновить «${label}» у ${pageLabel}?`}
          message="Hub пойдёт в OnlyFans API, это тратит кредиты."
          facts={[
            { label: "Куда", value: `${pageLabel}, OnlyFans` },
            { label: "Сколько стоит", value: "зависит от объёма, точной оценки нет" },
            { label: "Отменить", value: "нельзя, запросы уйдут сразу" },
          ]}
          confirmLabel={SYNC_LEVER_LABELS.trigger}
          pendingLabel="Обновляем…"
          tone="primary"
          isPending={mutations.trigger.isPending}
          onConfirm={() => void run("trigger")}
          onClose={() => setConfirm(null)}
        />
      )}
      {confirm === "reset" && (
        <Confirm
          title={`Сбросить «${label}»?`}
          message={<>{syncResetConfirmText(blockKey, pageLabel)} Новый сбор тратит кредиты OnlyFans API.</>}
          confirmLabel={shown.resetLabel}
          isPending={mutations.reset.isPending}
          onConfirm={() => void run("reset")}
          onClose={() => setConfirm(null)}
        />
      )}
    </div>
  );
}

function LegacyDetail({ block, off }: { block: SyncBlockStatus; off: boolean }) {
  const dependency = getDependencyWaitDetail(block);
  const attempts = formatAttemptsLine(block);
  const server = [
    getReasonSummary(block),
    getServerReasonText(block),
    block.error?.code ? `код ${block.error.code}` : null,
    block.error && block.error.consecutiveFailures > 0 ? `ошибок подряд: ${block.error.consecutiveFailures}` : null,
  ].filter((part): part is string => part !== null && part !== "");
  return (
    <div className="sys-detail">
      {!off && (
        <>
          <p>{formatBlockSummary(block)}</p>
          {dependency && <p>Сначала: {dependency}</p>}
          {block.nextRetryAt && <p>Следующая попытка: {formatNextTime(block.nextRetryAt)}</p>}
          {attempts && <p className="cell-second">{attempts}</p>}
        </>
      )}
      {block.substreams.length > 1 && (
        <div>
          <p className="sys-label">Потоки блока ({block.substreams.length})</p>
          <div className="ui-table-wrap">
            <table className="ui-table">
              <thead>
                <tr>
                  <th>Поток</th>
                  <th>Состояние</th>
                  <th>Последние данные</th>
                  <th>Следующее</th>
                  <th>Как часто</th>
                </tr>
              </thead>
              <tbody>
                {block.substreams.map((sub) => (
                  <tr key={sub.stream}>
                    <td className="md:whitespace-nowrap">{syncStreamLabel(sub.stream)}</td>
                    <td className="ui-table__muted">{off ? "выключено" : formatSubstreamStateLabel(sub)}</td>
                    <td className="ui-table__muted md:whitespace-nowrap">{momentOr(sub.succeededAt)}</td>
                    <td className="ui-table__muted md:whitespace-nowrap">{off ? "—" : formatNextTime(sub.nextDueAt) ?? "—"}</td>
                    <td className="ui-table__muted md:whitespace-nowrap">{off || sub.cadenceSeconds <= 0 ? "—" : formatCadence(sub.cadenceSeconds)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {server.length > 0 && (
        <Disclosure summary="Подробнее"><p className="text-ink-2" lang="en">{server.join(" · ")}</p></Disclosure>
      )}
    </div>
  );
}

/** «Что собирается» of an OnlyFans page (§3.2): grey while the API is off, the old levers behind «…» while it is on. */
export function LegacyBlocksTable({ page, ofapi, blocked }: { page: SyncBlocksPage; ofapi: OfapiStatus; blocked: string | null }) {
  const [open, setOpen] = useState<string | null>(null);
  const off = ofapi !== "on";
  return (
    <Card padding="none" title="Что собирается">
      <div className="ui-table-wrap">
        <table className={`ui-table sys-blocks${off ? " sys-mute" : ""}`}>
          <thead>
            <tr>
              <th>Блок</th>
              <th>Состояние</th>
              <th>Последние данные</th>
              <th className="sys-col-next">Следующее</th>
              <th className="sys-col-cadence">Как часто</th>
              <th><span className="sr-only">Действия</span></th>
            </tr>
          </thead>
          <tbody>
            {getBlockOrder().map((key) => {
              const block = page.blocks[key];
              const word = legacyWord(block, ofapi);
              const isOpen = open === key;
              const first = block.intervals[0];
              const description = key === "audience" ? "Подписчики страницы." : getBlockDescription(key);
              return (
                <Fragment key={key}>
                  <tr className="sys-click-row" onClick={() => setOpen(isOpen ? null : key)}>
                    <td>
                      <span className="sys-block-name">
                        <RowChevron open={isOpen} label={`${isOpen ? "Свернуть" : "Раскрыть"}: ${getBlockLabel(key)}`} onToggle={() => setOpen(isOpen ? null : key)} />
                        {getBlockLabel(key)}
                      </span>
                      <span className="cell-second sys-indent">{description}</span>
                    </td>
                    <td className="status-col">
                      {word === null ? <span className="text-ink-2">Недоступно</span> : <StatusBadge status={word} bare />}
                      {!off && block.state !== "not_available" && (
                        <>
                          <span className="cell-second sys-clamp">{formatBlockSummary(block)}</span>
                          <SyncBlockProgress block={block} />
                        </>
                      )}
                    </td>
                    <td className="ui-table__muted"><MomentCell at={block.succeededAt} empty="ещё не было" /></td>
                    <td className="sys-col-next ui-table__muted md:whitespace-nowrap">{off ? "—" : formatNextTime(block.nextDueAt) ?? "—"}</td>
                    <td className="sys-col-cadence ui-table__muted md:whitespace-nowrap">{off || !first ? "—" : formatCadence(first.cadenceSeconds)}</td>
                    <td className="sys-actions" onClick={(event) => event.stopPropagation()}>
                      <LegacyLevers pageLabel={page.pageLabel} block={block} blocked={off ? blocked ?? OFAPI_OFF_REASON : null} />
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="sys-detail-row">
                      <td colSpan={6}><LegacyDetail block={block} off={off} /></td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
