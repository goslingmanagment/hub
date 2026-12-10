import { useState, type FormEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { toast } from "sonner";
import type { PageChangeDesired, PageManageState } from "@agency_hub_core/contracts";
import { usePreparePageChange } from "@/api/page-changes";
import { Field } from "@/components/shared/Field";
import { Notice } from "@/components/ui/Notice";
import { Spinner } from "@/components/ui/Skeleton";
import { KIND_LABEL, KIND_ORDER, shortPost, triggerLabel, writeError } from "./pageManageWords.js";
import type { Names } from "./PageChangeSets.js";

type Facts = PageManageState["state"];
type Kind = PageChangeDesired["kind"];

/** What the form starts from: a kind and, for some, the rule, tier or wall to change («Изменить» on the page's face). */
export interface EditRequest { kind: Kind; id: string | null; nonce: number }

interface Values {
  kind: Kind;
  displayName: string;
  about: string;
  tags: string;
  /** "" — a new automated message. */
  ruleId: string;
  triggerType: "0" | "3" | "15";
  /** "" — any tier. */
  tierFilter: string;
  delaySeconds: string;
  cooldownSeconds: string;
  content: string;
  tierId: string;
  tierName: string;
  tierColor: string;
  tierBenefits: string;
  tierOrder: string[];
  /** "" — a new wall. */
  wallId: string;
  wallName: string;
  wallHidden: boolean;
  wallOrder: string[];
  pinsWall: string;
  pinsPosts: string;
}

const byPos = <T extends { id: string; pos: number | null }>(items: readonly T[]) => [...items].sort((a, b) => (a.pos ?? Number.MAX_SAFE_INTEGER) - (b.pos ?? Number.MAX_SAFE_INTEGER)).map((item) => item.id);
const pinsOf = (facts: Facts, wallId: string) => facts.pins.filter((pin) => pin.wallId === wallId).sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0)).map((pin) => pin.postId);
const trigger = (value: number | null): Values["triggerType"] => (value === 3 ? "3" : value === 15 ? "15" : "0");

/** The form's fields as the page shows the thing now. `id` null: the first one Hub may change; "": a new rule or wall. */
function valuesFor(facts: Facts, kind: Kind, id: string | null): Values {
  const editableRule = facts.automatedMessages.find((rule) => rule.attachments === 0 && [0, 3, 15].includes(rule.triggerType ?? -1));
  const rule = kind === "automated_message" ? (id === null ? editableRule : facts.automatedMessages.find((item) => item.id === id)) ?? null : null;
  const tier = (kind === "tier" && id !== null ? facts.tiers.find((item) => item.id === id) : undefined) ?? facts.tiers.find((item) => item.active) ?? null;
  const wall = kind === "wall" ? (id === null ? facts.walls.find((item) => !item.main) : facts.walls.find((item) => item.id === id)) ?? null : null;
  const mainWall = facts.walls.find((item) => item.main) ?? facts.walls[0] ?? null;
  const pinsWall = kind === "pins" && id !== null ? id : mainWall?.id ?? "";
  return {
    kind,
    displayName: facts.displayName ?? "",
    about: facts.about ?? "",
    tags: facts.tags.map((tag) => tag.tag).join(", "),
    ruleId: rule?.id ?? "",
    triggerType: rule ? trigger(rule.triggerType) : "3",
    tierFilter: rule?.tierId ?? "",
    delaySeconds: String(rule?.delaySeconds ?? 0),
    cooldownSeconds: String(rule?.cooldownSeconds ?? 0),
    content: rule?.content ?? "",
    tierId: tier?.id ?? "",
    tierName: tier?.name ?? "",
    tierColor: tier?.color ?? "#2699F7",
    tierBenefits: (tier?.benefits ?? []).join("\n"),
    tierOrder: byPos(facts.tiers),
    wallId: wall?.id ?? "",
    wallName: wall?.name ?? "",
    wallHidden: wall?.hidden ?? false,
    wallOrder: byPos(facts.walls),
    pinsWall,
    pinsPosts: pinsOf(facts, pinsWall).join("\n"),
  };
}

const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
const wholeNumber = (text: string, max: number): number | null => (/^\d+$/.test(text.trim()) && Number(text) <= max ? Number(text) : null);

/** The wanted state from the fields, or what is wrong with them. */
function desiredOf(values: Values): { desired: PageChangeDesired } | { error: string } {
  switch (values.kind) {
    case "display_name": {
      const displayName = values.displayName.trim();
      if (displayName === "" || displayName.length > 64) return { error: "Имя: от 1 до 64 знаков." };
      return { desired: { kind: "display_name", displayName } };
    }
    case "bio":
      if (values.about.length > 2000) return { error: "Описание: не больше 2000 знаков." };
      return { desired: { kind: "bio", about: values.about } };
    case "tags": {
      const tags = values.tags.split(/[,\n]/).map((tag) => tag.trim().replace(/^#+/, "").trim()).filter((tag) => tag !== "");
      if (tags.length > 30) return { error: "Тегов не больше 30." };
      if (tags.some((tag) => tag.length > 64)) return { error: "Тег: не длиннее 64 знаков." };
      return { desired: { kind: "tags", tags } };
    }
    case "automated_message": {
      const delaySeconds = wholeNumber(values.delaySeconds, 1800);
      const cooldownSeconds = wholeNumber(values.cooldownSeconds, 604_800);
      if (delaySeconds === null) return { error: "Задержка: целое число секунд, от 0 до 1800." };
      if (cooldownSeconds === null) return { error: "«Не чаще раза в»: целое число секунд, от 0 до 604 800 (неделя)." };
      if (values.content.trim() === "" || values.content.length > 5000) return { error: "Текст: от 1 до 5000 знаков." };
      const triggerType = Number(values.triggerType) as 0 | 3 | 15;
      return {
        desired: {
          kind: "automated_message", ruleId: values.ruleId === "" ? null : values.ruleId, triggerType,
          tierId: triggerType === 15 && values.tierFilter !== "" ? values.tierFilter : null,
          delaySeconds, cooldownSeconds, content: values.content,
        },
      };
    }
    case "tier": {
      const name = values.tierName.trim();
      const benefits = lines(values.tierBenefits);
      if (values.tierId === "") return { error: "Выберите тир." };
      if (name === "" || name.length > 120) return { error: "Название тира: от 1 до 120 знаков." };
      if (!/^#[0-9A-Fa-f]{6}$/.test(values.tierColor)) return { error: "Цвет: #RRGGBB." };
      if (benefits.length > 20 || benefits.some((benefit) => benefit.length > 300)) return { error: "Преимуществ не больше 20, каждое до 300 знаков." };
      return { desired: { kind: "tier", tierId: values.tierId, name, color: values.tierColor, benefits } };
    }
    case "tier_order":
      return { desired: { kind: "tier_order", tierIds: values.tierOrder } };
    case "wall": {
      const name = values.wallName.trim();
      if (name === "" || name.length > 32) return { error: "Название стены: от 1 до 32 знаков." };
      return { desired: { kind: "wall", wallId: values.wallId === "" ? null : values.wallId, name, hidden: values.wallHidden } };
    }
    case "wall_order":
      return { desired: { kind: "wall_order", wallIds: values.wallOrder } };
    case "pins": {
      const postIds = lines(values.pinsPosts);
      if (values.pinsWall === "") return { error: "Выберите стену." };
      if (postIds.some((postId) => !/^\d{1,30}$/.test(postId))) return { error: "Посты: номера из цифр, по одному в строке." };
      if (postIds.length > 10) return { error: "Закрепить можно не больше 10 постов." };
      return { desired: { kind: "pins", wallId: values.pinsWall, postIds } };
    }
  }
}

/** An order changed by ↑ and ↓; `fixedFirst`: the first stays first (the main wall). */
function OrderEditor({ ids, name, fixedFirst = false, onChange, label }: { ids: string[]; name: (id: string) => ReactNode; fixedFirst?: boolean; onChange: (ids: string[]) => void; label: string }) {
  const move = (from: number, to: number) => {
    const next = [...ids];
    [next[from], next[to]] = [next[to]!, next[from]!];
    onChange(next);
  };
  return (
    <ol className="pm-order-editor" aria-label={label}>
      {ids.map((id, index) => {
        const fixed = fixedFirst && index === 0;
        return (
          <li key={id}>
            <span className="pm-order-number">{index + 1}</span>
            <span className="pm-order-name">{name(id)}{fixed && <span className="fan-cell-sub"> · главная, остаётся первой</span>}</span>
            <button type="button" className="btn btn-sm btn-icon" aria-label={`Выше: ${String(index + 1)}`} disabled={fixed || index === 0 || (fixedFirst && index === 1)} onClick={() => move(index, index - 1)}><ArrowUp size={16} aria-hidden="true" /></button>
            <button type="button" className="btn btn-sm btn-icon" aria-label={`Ниже: ${String(index + 1)}`} disabled={fixed || index === ids.length - 1} onClick={() => move(index, index + 1)}><ArrowDown size={16} aria-hidden="true" /></button>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * «Изменить страницу»: one change of the page's face, its wanted state filled in from what Hub knows now. «Подготовить»
 * makes a draft set (nothing is sent): Hub checks it against the page and the model's forbidden words first.
 */
export function PageChangeForm({ pageLabel, facts, names, request, canPrepare, onPrepared }: {
  pageLabel: string;
  facts: Facts;
  names: Names;
  request: EditRequest;
  canPrepare: boolean;
  onPrepared: () => void;
}) {
  const prepare = usePreparePageChange(pageLabel);
  const [values, setValues] = useState<Values>(() => valuesFor(facts, request.kind, request.id));
  const [reason, setReason] = useState("");
  const [invalid, setInvalid] = useState<string | null>(null);
  const set = <K extends keyof Values>(key: K, value: Values[K]) => { setValues((current) => ({ ...current, [key]: value })); setInvalid(null); prepare.reset(); };
  const pick = (kind: Kind, id: string | null) => { setValues(valuesFor(facts, kind, id)); setInvalid(null); prepare.reset(); };
  const error = prepare.error ? writeError(prepare.error) : null;
  const mainWall = facts.walls.find((wall) => wall.main) ?? null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    const built = desiredOf(values);
    if ("error" in built) { setInvalid(built.error); return; }
    if (reason.trim().length < 3) { setInvalid("Напишите, зачем это: хотя бы пару слов."); return; }
    try {
      const prepared = await prepare.mutateAsync({ changes: [built.desired], reason: reason.trim(), idempotencyKey: crypto.randomUUID() });
      toast.success(`Набор #${prepared.id} готов: проверьте и утвердите`);
      setReason("");
      onPrepared();
    } catch {
      // Hub's refusal is shown under the form.
    }
  }

  return (
    <section id="pm-form" className="card scroll-mt-16" aria-labelledby="pm-form-title">
      <div className="card-header">
        <div>
          <h2 id="pm-form-title" className="card-title">Изменить страницу</h2>
          <p className="card-description">Ничего не уходит на Fansly, пока набор не утверждён.</p>
        </div>
      </div>
      <form className="card-body pm-form" onSubmit={(event) => void submit(event)}>
        <Field label="Что меняем">
          <select className="select pm-narrow" value={values.kind} onChange={(event) => pick(event.target.value as Kind, null)}>
            {KIND_ORDER.map((kind) => <option key={kind} value={kind}>{KIND_LABEL[kind]}</option>)}
          </select>
        </Field>

        {values.kind === "display_name" && (
          <Field label="Имя" hint={facts.displayName ? `Сейчас: ${facts.displayName}` : undefined}>
            <input className="input pm-narrow" value={values.displayName} maxLength={64} onChange={(event) => set("displayName", event.target.value)} />
          </Field>
        )}

        {values.kind === "bio" && (
          <Field label="Описание">
            <textarea className="textarea" rows={5} value={values.about} maxLength={2000} onChange={(event) => set("about", event.target.value)} />
          </Field>
        )}

        {values.kind === "tags" && (
          <Field label="Теги — весь список, как должен быть" hint="Через запятую или с новой строки, без #. До 30.">
            <textarea className="textarea" rows={3} value={values.tags} onChange={(event) => set("tags", event.target.value)} />
          </Field>
        )}

        {values.kind === "automated_message" && (
          <>
            <Field label="Автосообщение">
              <select className="select" value={values.ruleId} onChange={(event) => pick("automated_message", event.target.value)}>
                {facts.automatedMessages.map((rule) => (
                  <option key={rule.id} value={rule.id} disabled={rule.attachments > 0}>
                    {triggerLabel(rule.triggerType)}{rule.tierId ? ` · ${names.tier(rule.tierId)}` : ""} — {(rule.content ?? "").slice(0, 48)}{rule.attachments > 0 ? " (с вложениями: не меняется)" : ""}
                  </option>
                ))}
                <option value="">+ Новое автосообщение</option>
              </select>
            </Field>
            <div className="pm-grid">
              <Field label="Когда">
                <select className="select" value={values.triggerType} onChange={(event) => set("triggerType", event.target.value as Values["triggerType"])}>
                  <option value="3">{triggerLabel(3)}</option>
                  <option value="15">{triggerLabel(15)}</option>
                  <option value="0">{triggerLabel(0)}</option>
                </select>
              </Field>
              {values.triggerType === "15" && (
                <Field label="Тир">
                  <select className="select" value={values.tierFilter} onChange={(event) => set("tierFilter", event.target.value)}>
                    <option value="">Любой</option>
                    {facts.tiers.filter((tier) => tier.active).map((tier) => <option key={tier.id} value={tier.id}>{tier.name ?? tier.id}</option>)}
                  </select>
                </Field>
              )}
              <Field label="Задержка, с">
                <input className="input" inputMode="numeric" value={values.delaySeconds} onChange={(event) => set("delaySeconds", event.target.value)} />
              </Field>
              <Field label="Не чаще раза в, с">
                <input className="input" inputMode="numeric" value={values.cooldownSeconds} onChange={(event) => set("cooldownSeconds", event.target.value)} />
              </Field>
            </div>
            <Field label="Текст">
              <textarea className="textarea" rows={4} value={values.content} maxLength={5000} onChange={(event) => set("content", event.target.value)} />
            </Field>
          </>
        )}

        {values.kind === "tier" && (
          <>
            <Field label="Тир">
              <select className="select pm-narrow" value={values.tierId} onChange={(event) => pick("tier", event.target.value)}>
                {facts.tiers.map((tier) => <option key={tier.id} value={tier.id} disabled={!tier.active}>{tier.name ?? tier.id}{tier.active ? "" : " (не продаётся: не меняется)"}</option>)}
              </select>
            </Field>
            <div className="pm-grid">
              <Field label="Название">
                <input className="input" value={values.tierName} maxLength={120} onChange={(event) => set("tierName", event.target.value)} />
              </Field>
              <Field label="Цвет">
                <span className="pm-color">
                  <input type="color" aria-label="Цвет тира" value={/^#[0-9A-Fa-f]{6}$/.test(values.tierColor) ? values.tierColor : "#000000"} onChange={(event) => set("tierColor", event.target.value.toUpperCase())} />
                  <input className="input" value={values.tierColor} maxLength={7} onChange={(event) => set("tierColor", event.target.value)} />
                </span>
              </Field>
            </div>
            <Field label="Преимущества" hint="По одному в строке. Цены и планы тира Hub не меняет.">
              <textarea className="textarea" rows={4} value={values.tierBenefits} onChange={(event) => set("tierBenefits", event.target.value)} />
            </Field>
          </>
        )}

        {values.kind === "tier_order" && (
          <div>
            <span className="field-label">Порядок тиров</span>
            <OrderEditor label="Порядок тиров" ids={values.tierOrder} name={names.tier} onChange={(ids) => set("tierOrder", ids)} />
          </div>
        )}

        {values.kind === "wall" && (
          <>
            <Field label="Стена">
              <select className="select pm-narrow" value={values.wallId} onChange={(event) => pick("wall", event.target.value)}>
                {facts.walls.map((wall) => <option key={wall.id} value={wall.id} disabled={wall.main}>{wall.name ?? wall.id}{wall.main ? " (главная: не меняется)" : ""}</option>)}
                <option value="">+ Новая стена</option>
              </select>
            </Field>
            <Field label="Название">
              <input className="input pm-narrow" value={values.wallName} maxLength={32} onChange={(event) => set("wallName", event.target.value)} />
            </Field>
            <label className="pm-check">
              <input type="checkbox" checked={values.wallHidden} onChange={(event) => set("wallHidden", event.target.checked)} />
              Скрыта от фанов
            </label>
          </>
        )}

        {values.kind === "wall_order" && (
          <div>
            <span className="field-label">Порядок стен</span>
            <OrderEditor label="Порядок стен" ids={values.wallOrder} name={names.wall} fixedFirst={mainWall !== null && values.wallOrder[0] === mainWall.id} onChange={(ids) => set("wallOrder", ids)} />
          </div>
        )}

        {values.kind === "pins" && (
          <>
            <Field label="Стена">
              <select className="select pm-narrow" value={values.pinsWall} onChange={(event) => pick("pins", event.target.value)}>
                {facts.walls.map((wall) => <option key={wall.id} value={wall.id}>{wall.name ?? wall.id}</option>)}
              </select>
            </Field>
            <Field label="Закреплённые посты — сверху вниз" hint={`Номера постов, по одному в строке, до 10. Сейчас: ${pinsOf(facts, values.pinsWall).map(shortPost).join(", ") || "ничего"}.`}>
              <textarea className="textarea pm-mono" rows={4} value={values.pinsPosts} onChange={(event) => set("pinsPosts", event.target.value)} />
            </Field>
          </>
        )}

        <Field label="Зачем">
          <textarea className="textarea" rows={2} value={reason} maxLength={500} placeholder="пару слов: зачем это" onChange={(event) => { setReason(event.target.value); setInvalid(null); }} />
        </Field>

        {invalid && <p className="field-error" role="alert">{invalid}</p>}
        {error && <Notice tone="danger" role="alert" detail={error.detail}>{error.text}</Notice>}
        {!canPrepare && <Notice tone="off">Управление этой страницей выключено: включите его вверху, чтобы готовить изменения.</Notice>}

        <div className="pm-form-actions">
          <button type="submit" className="btn btn-primary" disabled={!canPrepare || prepare.isPending}>
            {prepare.isPending && <Spinner />}
            {prepare.isPending ? "Готовим…" : "Подготовить"}
          </button>
        </div>
      </form>
    </section>
  );
}
