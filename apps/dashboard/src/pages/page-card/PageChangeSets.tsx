import { useState, type ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import { toast } from "sonner";
import type { PageChangeSetWire, PageChangeWire, PageManageState } from "@agency_hub_core/contracts";
import { useApprovePageChange, useDiscardPageChange, useResolvePageChange, useUndoPageChange } from "@/api/page-changes";
import { ModalShell } from "@/components/shared/ModalShell";
import { Disclosure } from "@agency_hub_core/ui/console/Disclosure";
import { Notice } from "@agency_hub_core/ui/console/Notice";
import { Segmented } from "@agency_hub_core/ui/console/Segmented";
import { Spinner } from "@agency_hub_core/ui/console/Skeleton";
import { StatusBadge } from "@agency_hub_core/ui/console/StatusBadge";
import { formatAgo, formatDateTime } from "@agency_hub_core/look/format";
import { PAGE_CHANGE_SET_STATUS, PAGE_CHANGE_STATUS, PAGE_CHANGE_STEP_STATE } from "@agency_hub_core/ui/console/statusWords";
import { FIELD_LABEL, KIND_LABEL, SOURCE_LABEL, actorLabel, changeReasonLabel, secondsLabel, shortPost, stepLabel, triggerLabel, writeError } from "./pageManageWords.js";

type Facts = PageManageState["state"];
type Change = PageChangeWire;
type ChangeSet = PageChangeSetWire;

/** Ids of the page's tiers and walls by their names, for a diff that names them by id. */
export interface Names {
  tier: (id: string) => string;
  wall: (id: string) => string;
}

export function namesOf(facts: Facts | undefined): Names {
  const tiers = new Map((facts?.tiers ?? []).map((tier) => [tier.id, tier.name ?? "без названия"]));
  const walls = new Map((facts?.walls ?? []).map((wall) => [wall.id, wall.name ?? "без названия"]));
  return { tier: (id) => tiers.get(id) ?? `тир ${shortPost(id)}`, wall: (id) => walls.get(id) ?? `стена ${shortPost(id)}` };
}

/** A set still waits for someone or something: a draft, an approved or running one, or one with a change to resolve. */
const isOpen = (set: ChangeSet) => set.status === "draft" || set.status === "approved" || set.status === "running" || set.allowedActions.includes("resolve");

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

// ── the diff ─────────────────────────────────────────────────────────────────

function Arrow() {
  return <ArrowRight size={14} aria-label="станет" className="pm-arrow" />;
}

/** A list (tags, benefits): what stays plain, what comes green, what goes struck out. */
function ListDiff({ before, after }: { before: string[]; after: string[] }) {
  const had = new Set(before.map((item) => item.toLowerCase()));
  const wanted = new Set(after.map((item) => item.toLowerCase()));
  const removed = before.filter((item) => !wanted.has(item.toLowerCase()));
  return (
    <span className="pm-chips">
      {after.map((item) => <span key={`+${item}`} className={`badge ${had.has(item.toLowerCase()) ? "" : "pm-added"}`}>{had.has(item.toLowerCase()) ? item : `+ ${item}`}</span>)}
      {removed.map((item) => <span key={`-${item}`} className="badge pm-removed" title="уберётся">{item}</span>)}
      {after.length === 0 && removed.length === 0 && <span className="text-text-muted">пусто</span>}
    </span>
  );
}

/** An order (tiers, walls, pins): before and after, numbered, side by side. */
function OrderDiff({ before, after, name }: { before: string[]; after: string[]; name: (id: string) => ReactNode }) {
  const column = (ids: string[], label: string) => (
    <div>
      <p className="pm-col-label">{label}</p>
      {ids.length === 0 ? <p className="text-text-muted">ничего</p> : <ol className="pm-order">{ids.map((id) => <li key={id}>{name(id)}</li>)}</ol>}
    </div>
  );
  return <div className="pm-columns">{column(before, "Было")}{column(after, "Станет")}</div>;
}

/** A long text (a bio, a message): was and will be, side by side. */
function TextDiff({ before, after }: { before: unknown; after: unknown }) {
  return (
    <div className="pm-columns">
      <div><p className="pm-col-label">Было</p><p className="pm-text">{typeof before === "string" && before !== "" ? before : <span className="text-text-muted">пусто</span>}</p></div>
      <div><p className="pm-col-label">Станет</p><p className="pm-text pm-text-after">{typeof after === "string" && after !== "" ? after : <span className="text-text-muted">пусто</span>}</p></div>
    </div>
  );
}

function Swatch({ color }: { color: string | null }) {
  return color ? <span className="pm-swatch-line"><span className="pm-swatch" style={{ background: color }} aria-hidden="true" />{color}</span> : <span className="text-text-muted">—</span>;
}

function PostLink({ postId }: { postId: string }) {
  return <a className="link" href={`https://fansly.com/post/${postId}`} target="_blank" rel="noreferrer" title={postId}>{shortPost(postId)}</a>;
}

function scalar(field: string, value: unknown, names: Names): ReactNode {
  if (value === null || value === undefined) return <span className="text-text-muted">—</span>;
  switch (field) {
    case "triggerType": return triggerLabel(typeof value === "number" ? value : null);
    case "tierId": return typeof value === "string" ? names.tier(value) : "—";
    case "delaySeconds":
    case "cooldownSeconds": return secondsLabel(typeof value === "number" ? value : null);
    case "hidden": return value === true ? "скрыта" : "видна";
    case "color": return <Swatch color={typeof value === "string" ? value : null} />;
    default: return typeof value === "string" ? value : JSON.stringify(value);
  }
}

function DiffValue({ kind, field, before, after, names }: { kind: Change["kind"]; field: string; before: unknown; after: unknown; names: Names }) {
  if (field === "tags" || field === "benefits") return <ListDiff before={strings(before)} after={strings(after)} />;
  if (field === "order") return <OrderDiff before={strings(before)} after={strings(after)} name={kind === "tier_order" ? names.tier : names.wall} />;
  if (field === "pins") return <OrderDiff before={strings(before)} after={strings(after)} name={(id) => <PostLink postId={id} />} />;
  if (field === "about" || field === "content") return <TextDiff before={before} after={after} />;
  // A wanted tier filter of «any» is null on both sides of a new rule: say «любой» rather than a dash.
  const show = (value: unknown) => (field === "tierId" && value === null ? "любой" : scalar(field, value, names));
  if (before === null) return <span className="pm-inline"><span className="pm-after">{show(after)}</span></span>;
  return <span className="pm-inline"><span className="pm-before">{show(before)}</span><Arrow /><span className="pm-after">{show(after)}</span></span>;
}

/** The diff lines of one change, each named only where the change has several fields. */
export function ChangeDiff({ change, names }: { change: Change; names: Names }) {
  const named = change.kind === "automated_message" || change.kind === "tier" || change.kind === "wall";
  if (change.diff.length === 0) return <p className="text-text-muted">Без изменений.</p>;
  return (
    <dl className={named ? "pm-diff pm-diff-named" : "pm-diff"}>
      {change.diff.map((line) => (
        <div key={line.field} className="contents">
          {named && <dt>{FIELD_LABEL[line.field] ?? line.field}</dt>}
          <dd><DiffValue kind={change.kind} field={line.field} before={line.before} after={line.after} names={names} /></dd>
        </div>
      ))}
    </dl>
  );
}

function Warnings({ changes }: { changes: readonly Change[] }) {
  const warnings = [...new Set(changes.flatMap((change) => change.warnings))];
  if (warnings.length === 0) return null;
  return <Notice tone="warning">{warnings.length === 1 ? warnings[0] : <ul className="pm-warnings">{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}</Notice>;
}

function Steps({ change }: { change: Change }) {
  const busy = change.steps.some((step) => step.state !== "pending" && step.state !== "skipped");
  const done = change.steps.filter((step) => step.state === "applied" || step.state === "already_matched").length;
  return (
    <Disclosure label={`Шаги: ${done > 0 ? `${done} из ${change.steps.length}` : change.steps.length}`} open={busy && change.status !== "applied" ? true : undefined}>
      <ol className="pm-steps">
        {change.steps.map((step) => (
          <li key={step.id}>
            <span className="pm-step-name">{stepLabel(step.route, step.intent)}</span>
            <StatusBadge status={PAGE_CHANGE_STEP_STATE[step.state]} bare />
            {step.stateReason && <span className="fan-cell-sub">{step.stateReason}</span>}
            {step.state === "pending" && step.notBefore && <span className="fan-cell-sub">не раньше {formatDateTime(step.notBefore)}</span>}
            {step.finishedAt && step.state !== "pending" && <span className="fan-cell-sub">{formatDateTime(step.finishedAt)}</span>}
          </li>
        ))}
      </ol>
    </Disclosure>
  );
}

// ── a set ────────────────────────────────────────────────────────────────────

type Dialog =
  | { kind: "approve"; set: ChangeSet }
  | { kind: "discard"; set: ChangeSet }
  | { kind: "resolve"; set: ChangeSet; change: Change }
  | { kind: "undo"; set: ChangeSet };

function SetCard({ set, names, open }: { set: ChangeSet; names: Names; open: (dialog: Dialog) => void }) {
  const status = PAGE_CHANGE_SET_STATUS[set.status];
  const title = set.title ?? set.changes.map((change) => KIND_LABEL[change.kind]).join(" · ");
  // A change in the state of its set (a draft, an approved, an applied set) says nothing of its own.
  const sharesStatus = set.changes.every((change) => change.status === set.status);
  const can = (action: ChangeSet["allowedActions"][number]) => set.allowedActions.includes(action);
  return (
    <article className="card pm-set" aria-labelledby={`pm-set-${set.id}`}>
      <div className="card-header pm-set-head">
        <div className="pm-set-title">
          <StatusBadge status={status} />
          <h3 id={`pm-set-${set.id}`} className="card-title">{title}</h3>
          <span className="fan-cell-sub">#{set.id}</span>
        </div>
        <div className="pm-actions">
          {can("approve") && <button type="button" className="btn btn-primary btn-sm" onClick={() => open({ kind: "approve", set })}>Утвердить</button>}
          {can("undo") && <button type="button" className="btn btn-sm" onClick={() => open({ kind: "undo", set })}>Откатить</button>}
          {can("discard") && <button type="button" className="btn btn-ghost btn-sm" onClick={() => open({ kind: "discard", set })}>Отменить</button>}
        </div>
      </div>
      <div className="card-body pm-set-body">
        <div className="pm-set-meta">
          <p className="pm-reason">{set.reason}</p>
          <p className="fan-cell-sub">
            Подготовил {actorLabel(set.preparedBy)}{set.source === "rollback" && set.parentChangeSetId !== null ? `, откат #${set.parentChangeSetId}` : set.source !== "owner_ui" && set.source !== "agent_key" ? `, ${SOURCE_LABEL[set.source]}` : ""} · {formatAgo(set.createdAt)}
            {set.approvedBy && set.approvedAt && <> · утвердил {actorLabel(set.approvedBy)} {formatAgo(set.approvedAt)}</>}
            {set.finishedAt && set.status !== "discarded" && <> · закончено {formatAgo(set.finishedAt)}</>}
          </p>
          {set.status === "discarded" && set.statusReason && <p className="fan-cell-sub">Отменено: {set.statusReason}</p>}
        </div>
        <Warnings changes={set.changes} />
        <ul className="pm-changes">
          {set.changes.map((change) => (
            <li key={change.id} className="pm-change">
              <div className="pm-change-head">
                <span className="pm-change-kind">{KIND_LABEL[change.kind]}</span>
                {!sharesStatus && <StatusBadge status={PAGE_CHANGE_STATUS[change.status]} bare />}
                {(change.status === "unknown" || change.status === "held") && can("resolve") && (
                  <button type="button" className="btn btn-sm" onClick={() => open({ kind: "resolve", set, change })}>Разобрать</button>
                )}
              </div>
              {change.status !== "discarded" && changeReasonLabel(change.statusReason) && <p className="fan-cell-sub">{changeReasonLabel(change.statusReason)}</p>}
              <ChangeDiff change={change} names={names} />
              {change.steps.length > 0 && <Steps change={change} />}
            </li>
          ))}
        </ul>
      </div>
    </article>
  );
}

/** «Изменения»: the page's sets, the open ones first; each with the buttons Hub allows on it. */
export function PageChangeSets({ pageLabel, sets, names, profileUrl, loading, failed, retry }: {
  pageLabel: string;
  sets: readonly ChangeSet[];
  names: Names;
  profileUrl: string | null;
  loading: boolean;
  failed: boolean;
  retry: () => void;
}) {
  const [view, setView] = useState<"open" | "all">("open");
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const open = sets.filter(isOpen);
  const shown = view === "open" ? open : sets;
  return (
    <section className="pm-sets" aria-labelledby="pm-sets-title">
      <div className="pm-sets-head">
        <h2 id="pm-sets-title" className="section-title scroll-mt-16">Изменения</h2>
        <Segmented
          label="Какие изменения показать"
          value={view}
          onChange={setView}
          options={[{ value: "open", label: "Открытые", count: open.length }, { value: "all", label: "Все", count: sets.length }]}
        />
      </div>
      {loading ? (
        <div className="card"><div className="card-body"><Spinner /></div></div>
      ) : failed ? (
        <Notice tone="warning" role="alert" action={<button type="button" className="btn btn-sm" onClick={retry}>Повторить</button>}>Список изменений не загрузился.</Notice>
      ) : shown.length === 0 ? (
        <p className="fan-muted-line">{view === "open" ? "Открытых изменений нет." : "Изменений ещё не было."}</p>
      ) : (
        shown.map((set) => <SetCard key={set.id} set={set} names={names} open={setDialog} />)
      )}
      {dialog && <ActionDialog pageLabel={pageLabel} dialog={dialog} names={names} profileUrl={profileUrl} onClose={() => setDialog(null)} />}
    </section>
  );
}

// ── the dialogs ──────────────────────────────────────────────────────────────

const REASON_MIN = 3;

function ActionDialog({ pageLabel, dialog, names, profileUrl, onClose }: { pageLabel: string; dialog: Dialog; names: Names; profileUrl: string | null; onClose: () => void }) {
  const approve = useApprovePageChange(pageLabel);
  const discard = useDiscardPageChange(pageLabel);
  const resolve = useResolvePageChange(pageLabel);
  const undo = useUndoPageChange(pageLabel);
  // One key per window: the request this window makes is one request.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [reason, setReason] = useState("");
  const [outcome, setOutcome] = useState<"applied" | "not_applied" | null>(null);
  const write = { approve, discard, resolve, undo }[dialog.kind];
  const { set } = dialog;
  const pending = write.isPending;
  const error = write.error ? writeError(write.error) : null;
  const ready = reason.trim().length >= REASON_MIN && (dialog.kind !== "resolve" || outcome !== null);

  async function submit() {
    const why = reason.trim();
    try {
      if (dialog.kind === "approve") {
        await approve.mutateAsync({ id: set.id, body: { setSha256: set.setSha256, reason: why, idempotencyKey } });
        toast.success(`Набор #${set.id} утверждён: Hub запишет его по шагам`);
      } else if (dialog.kind === "discard") {
        await discard.mutateAsync({ id: set.id, reason: why });
        toast.success(`Набор #${set.id} отменён`);
      } else if (dialog.kind === "resolve") {
        await resolve.mutateAsync({ id: set.id, body: { changeId: dialog.change.id, outcome: outcome!, reason: why } });
        toast.success("Записано");
      } else {
        const back = await undo.mutateAsync({ id: set.id, body: { reason: why, idempotencyKey } });
        toast.success(`Черновик отката #${back.id} готов: проверьте и утвердите`);
      }
      onClose();
    } catch {
      // The refusal stays in the window, with one button left.
    }
  }

  const text = {
    approve: { title: `Утвердить набор #${set.id} для ${pageLabel}?`, message: "Hub запишет это на Fansly по шагам, с паузами. Тексты сразу увидят живые фаны.", confirm: "Утвердить", pendingLabel: "Утверждаем…", tone: "btn-primary" },
    discard: { title: `Отменить набор #${set.id} для ${pageLabel}?`, message: "Ничего из него не уйдёт на Fansly.", confirm: "Отменить набор", pendingLabel: "Отменяем…", tone: "btn-danger" },
    resolve: { title: `Разобрать: ${KIND_LABEL[dialog.kind === "resolve" ? dialog.change.kind : "pins"]}`, message: "Hub не знает, прошла ли запись. Посмотрите страницу на Fansly и скажите, что там.", confirm: "Записать", pendingLabel: "Записываем…", tone: "btn-primary" },
    undo: { title: `Откатить набор #${set.id} на ${pageLabel}?`, message: "Hub подготовит черновик, который вернёт как было. Его тоже нужно будет утвердить.", confirm: "Подготовить откат", pendingLabel: "Готовим…", tone: "btn-primary" },
  }[dialog.kind];
  const close = () => { if (!pending) onClose(); };
  const shownChanges = dialog.kind === "resolve" ? [dialog.change] : dialog.kind === "approve" ? set.changes : [];

  return (
    <ModalShell title={text.title} onClose={close} size="short">
      <div className="space-y-4">
        <p className="dialog-text">{text.message}</p>
        {shownChanges.length > 0 && (
          <ul className="pm-changes pm-dialog-changes">
            {shownChanges.map((change) => (
              <li key={change.id} className="pm-change">
                <span className="pm-change-kind">{KIND_LABEL[change.kind]}</span>
                <ChangeDiff change={change} names={names} />
              </li>
            ))}
          </ul>
        )}
        {(dialog.kind === "approve" || dialog.kind === "undo") && <Warnings changes={set.changes} />}
        {dialog.kind === "resolve" && (
          <div className="pm-resolve">
            {profileUrl && <a className="link" href={profileUrl} target="_blank" rel="noreferrer">Открыть страницу на Fansly</a>}
            <Segmented
              label="Что на странице"
              value={outcome}
              onChange={setOutcome}
              options={[{ value: "applied", label: "Прошла" }, { value: "not_applied", label: "Не прошла" }]}
            />
          </div>
        )}
        {!error && (
          <label className="block">
            <span className="field-label">Причина</span>
            <textarea className="textarea" rows={2} value={reason} maxLength={500} placeholder={dialog.kind === "approve" ? "например: проверил, всё верно" : ""} onChange={(event) => setReason(event.target.value)} data-autofocus />
          </label>
        )}
        {error && <Notice tone="danger" role="alert" detail={error.detail}>{error.text}</Notice>}
      </div>
      <div className="dialog-actions">
        {error ? (
          <button type="button" className="btn" onClick={close}>Закрыть</button>
        ) : (
          <>
            <button type="button" className="btn" onClick={close} disabled={pending}>Назад</button>
            <button type="button" className={`btn ${text.tone}`} disabled={pending || !ready} onClick={() => void submit()}>
              {pending && <Spinner />}
              {pending ? text.pendingLabel : text.confirm}
            </button>
          </>
        )}
      </div>
    </ModalShell>
  );
}
