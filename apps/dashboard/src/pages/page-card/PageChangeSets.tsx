import { useState, type ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import type { PageChangeSetWire, PageChangeWire, PageManageState } from "@agency_hub_core/contracts";
import { useApprovePageChange, useDiscardPageChange, useResolvePageChange, useUndoPageChange } from "@/api/page-changes";
import { Badge, Button, Disclosure, Field, Modal, Notice, Section, Segmented, Spinner, StatusBadge, Textarea, toast } from "@agency_hub_core/ui";
import { formatAgo, formatDateTime } from "@agency_hub_core/look/format";
import { PAGE_CHANGE_SET_STATUS, PAGE_CHANGE_STATUS, PAGE_CHANGE_STEP_STATE } from "@agency_hub_core/ui/statusWords";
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

/** A colour of the page's own, beside its name or its number. */
export function Swatch({ color, children }: { color: string | null; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2">
      <span className="pm-swatch" style={{ background: color ?? "transparent" }} aria-hidden="true" />
      {children}
    </span>
  );
}

/** A list (tags, benefits): what stays plain, what comes green, what goes struck out. */
function ListDiff({ before, after }: { before: string[]; after: string[] }) {
  const had = new Set(before.map((item) => item.toLowerCase()));
  const wanted = new Set(after.map((item) => item.toLowerCase()));
  const removed = before.filter((item) => !wanted.has(item.toLowerCase()));
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      {after.map((item) => had.has(item.toLowerCase())
        ? <Badge key={item}>{item}</Badge>
        : <Badge key={item} className="bg-good-soft text-good-text">+ {item}</Badge>)}
      {removed.map((item) => <Badge key={item} className="bg-bad-soft text-bad-text line-through" title="уберётся">{item}</Badge>)}
      {after.length === 0 && removed.length === 0 && <span className="text-ink-3">пусто</span>}
    </span>
  );
}

/** An order (tiers, walls, pins): before and after, numbered, side by side. */
function OrderDiff({ before, after, name }: { before: string[]; after: string[]; name: (id: string) => ReactNode }) {
  const column = (ids: string[], label: string) => (
    <div>
      <p className="pm-col-label">{label}</p>
      {ids.length === 0 ? <p className="text-ink-3">ничего</p> : (
        <ol className="list-decimal space-y-0.5 pl-5">{ids.map((id) => <li key={id}>{name(id)}</li>)}</ol>
      )}
    </div>
  );
  return <div className="pm-columns">{column(before, "Было")}{column(after, "Станет")}</div>;
}

/** A long text (a bio, a message): was and will be, side by side. */
function TextDiff({ before, after }: { before: unknown; after: unknown }) {
  const column = (value: unknown, label: string, look: string) => (
    <div>
      <p className="pm-col-label">{label}</p>
      <p className={look}>{typeof value === "string" && value !== "" ? value : <span className="text-ink-3">пусто</span>}</p>
    </div>
  );
  return <div className="pm-columns">{column(before, "Было", "pm-text")}{column(after, "Станет", "pm-text pm-text-after")}</div>;
}

export function PostLink({ postId }: { postId: string }) {
  return <a className="ui-link" href={`https://fansly.com/post/${postId}`} target="_blank" rel="noreferrer" title={postId}>{shortPost(postId)}</a>;
}

function scalar(field: string, value: unknown, names: Names): ReactNode {
  if (value === null || value === undefined) return <span className="text-ink-3">—</span>;
  switch (field) {
    case "triggerType": return triggerLabel(typeof value === "number" ? value : null);
    case "tierId": return typeof value === "string" ? names.tier(value) : "—";
    case "delaySeconds":
    case "cooldownSeconds": return secondsLabel(typeof value === "number" ? value : null);
    case "hidden": return value === true ? "скрыта" : "видна";
    case "color": return typeof value === "string" ? <Swatch color={value}>{value}</Swatch> : <span className="text-ink-3">—</span>;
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
  if (before === null) return <span className="font-medium">{show(after)}</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="text-ink-2 line-through decoration-line-strong">{show(before)}</span>
      <ArrowRight size={14} aria-label="станет" className="shrink-0 text-ink-3" />
      <span className="font-medium">{show(after)}</span>
    </span>
  );
}

/** The diff lines of one change, each named only where the change has several fields. */
export function ChangeDiff({ change, names }: { change: Change; names: Names }) {
  const named = change.kind === "automated_message" || change.kind === "tier" || change.kind === "wall";
  if (change.diff.length === 0) return <p className="text-ink-3">Без изменений.</p>;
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
  return (
    <Notice tone="warning">
      {warnings.length === 1 ? warnings[0] : <ul className="list-disc pl-4.5">{warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}
    </Notice>
  );
}

function Steps({ change }: { change: Change }) {
  const busy = change.steps.some((step) => step.state !== "pending" && step.state !== "skipped");
  const done = change.steps.filter((step) => step.state === "applied" || step.state === "already_matched").length;
  return (
    <Disclosure
      summary={`Шаги: ${done > 0 ? `${done} из ${change.steps.length}` : change.steps.length}`}
      open={busy && change.status !== "applied" ? true : undefined}
    >
      <ol className="grid gap-1.5">
        {change.steps.map((step) => (
          <li key={step.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="min-w-50">{stepLabel(step.route, step.intent)}</span>
            <StatusBadge status={PAGE_CHANGE_STEP_STATE[step.state]} bare />
            {step.stateReason && <span className="cell-sub">{step.stateReason}</span>}
            {step.state === "pending" && step.notBefore && <span className="cell-sub">не раньше {formatDateTime(step.notBefore)}</span>}
            {step.finishedAt && step.state !== "pending" && <span className="cell-sub">{formatDateTime(step.finishedAt)}</span>}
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
  const origin = set.source === "rollback" && set.parentChangeSetId !== null
    ? `откат #${set.parentChangeSetId}`
    : set.source === "owner_ui" || set.source === "agent_key" ? null : SOURCE_LABEL[set.source];
  return (
    <article className="ui-card" aria-labelledby={`pm-set-${set.id}`}>
      <div className="ui-card__head">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <StatusBadge status={status} />
          <h3 id={`pm-set-${set.id}`} className="ui-card__title">{title}</h3>
          <span className="cell-sub">#{set.id}</span>
        </div>
        <div className="ui-card__actions">
          {can("approve") && <Button variant="primary" size="sm" onClick={() => open({ kind: "approve", set })}>Утвердить</Button>}
          {can("undo") && <Button size="sm" onClick={() => open({ kind: "undo", set })}>Откатить</Button>}
          {can("discard") && <Button variant="ghost" size="sm" onClick={() => open({ kind: "discard", set })}>Отменить</Button>}
        </div>
      </div>
      <div className="ui-card__body grid gap-4">
        <div>
          <p>{set.reason}</p>
          <p className="cell-sub">
            Подготовил {actorLabel(set.preparedBy)}{origin && `, ${origin}`} · {formatAgo(set.createdAt)}
            {set.approvedBy && set.approvedAt && <> · утвердил {actorLabel(set.approvedBy)} {formatAgo(set.approvedAt)}</>}
            {set.finishedAt && set.status !== "discarded" && <> · закончено {formatAgo(set.finishedAt)}</>}
          </p>
          {set.status === "discarded" && set.statusReason && <p className="cell-sub">Отменено: {set.statusReason}</p>}
        </div>
        <Warnings changes={set.changes} />
        <ul className="grid gap-3">
          {set.changes.map((change) => (
            <li key={change.id} className="pm-change">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-semibold">{KIND_LABEL[change.kind]}</span>
                {!sharesStatus && <StatusBadge status={PAGE_CHANGE_STATUS[change.status]} bare />}
                {(change.status === "unknown" || change.status === "held") && can("resolve") && (
                  <Button size="sm" onClick={() => open({ kind: "resolve", set, change })}>Разобрать</Button>
                )}
              </div>
              {change.status !== "discarded" && changeReasonLabel(change.statusReason) && <p className="cell-sub">{changeReasonLabel(change.statusReason)}</p>}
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
    <Section id="pm-sets" title="Изменения" actions={(
      <Segmented
        label="Какие изменения показать"
        value={view}
        onChange={setView}
        options={[{ value: "open", label: "Открытые", count: open.length }, { value: "all", label: "Все", count: sets.length }]}
      />
    )}>
      {loading ? (
        <div className="ui-card"><div className="ui-card__body"><Spinner /></div></div>
      ) : failed ? (
        <Notice tone="warning" role="alert" action={<Button size="sm" onClick={retry}>Повторить</Button>}>Список изменений не загрузился.</Notice>
      ) : shown.length === 0 ? (
        <p className="text-14 text-ink-2">{view === "open" ? "Открытых изменений нет." : "Изменений ещё не было."}</p>
      ) : (
        shown.map((set) => <SetCard key={set.id} set={set} names={names} open={setDialog} />)
      )}
      {dialog && <ActionDialog pageLabel={pageLabel} dialog={dialog} names={names} profileUrl={profileUrl} onClose={() => setDialog(null)} />}
    </Section>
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
    approve: { title: `Утвердить набор #${set.id} для ${pageLabel}?`, message: "Hub запишет это на Fansly по шагам, с паузами. Тексты сразу увидят живые фаны.", confirm: "Утвердить", pendingLabel: "Утверждаем…" },
    discard: { title: `Отменить набор #${set.id} для ${pageLabel}?`, message: "Ничего из него не уйдёт на Fansly.", confirm: "Отменить набор", pendingLabel: "Отменяем…" },
    resolve: { title: `Разобрать: ${KIND_LABEL[dialog.kind === "resolve" ? dialog.change.kind : "pins"]}`, message: "Hub не знает, прошла ли запись. Посмотрите страницу на Fansly и скажите, что там.", confirm: "Записать", pendingLabel: "Записываем…" },
    undo: { title: `Откатить набор #${set.id} на ${pageLabel}?`, message: "Hub подготовит черновик, который вернёт как было. Его тоже нужно будет утвердить.", confirm: "Подготовить откат", pendingLabel: "Готовим…" },
  }[dialog.kind];
  const close = () => { if (!pending) onClose(); };
  const shownChanges = dialog.kind === "resolve" ? [dialog.change] : dialog.kind === "approve" ? set.changes : [];

  return (
    <Modal title={text.title} onClose={close} actions={error ? <Button onClick={close}>Закрыть</Button> : (
      <>
        <Button onClick={close} disabled={pending}>Назад</Button>
        <Button variant={dialog.kind === "discard" ? "danger" : "primary"} loading={pending} disabled={!ready} onClick={() => void submit()}>
          {pending ? text.pendingLabel : text.confirm}
        </Button>
      </>
    )}>
      <div className="grid gap-4">
        <p className="ui-modal__text">{text.message}</p>
        {shownChanges.length > 0 && (
          <ul className="grid max-h-[50vh] gap-3 overflow-auto">
            {shownChanges.map((change) => (
              <li key={change.id} className="pm-change">
                <span className="font-semibold">{KIND_LABEL[change.kind]}</span>
                <ChangeDiff change={change} names={names} />
              </li>
            ))}
          </ul>
        )}
        {(dialog.kind === "approve" || dialog.kind === "undo") && <Warnings changes={set.changes} />}
        {dialog.kind === "resolve" && (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            {profileUrl && <a className="ui-link" href={profileUrl} target="_blank" rel="noreferrer">Открыть страницу на Fansly</a>}
            <Segmented
              label="Что на странице"
              value={outcome}
              onChange={setOutcome}
              options={[{ value: "applied", label: "Прошла" }, { value: "not_applied", label: "Не прошла" }]}
            />
          </div>
        )}
        {!error && (
          <Field label="Причина">
            {(control) => (
              <Textarea
                {...control}
                rows={2}
                value={reason}
                maxLength={500}
                placeholder={dialog.kind === "approve" ? "например: проверил, всё верно" : undefined}
                onChange={(event) => setReason(event.target.value)}
                data-autofocus
              />
            )}
          </Field>
        )}
        {error && <Notice tone="danger" role="alert" title={error.text}>{error.detail}</Notice>}
      </div>
    </Modal>
  );
}
