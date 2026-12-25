import { useState } from "react";
import type { CustomOrderCard } from "@agency_hub_core/contracts";
import { Button, Field, KeyValue, Modal, Notice, PageLabel, Textarea, TextInput, toast } from "@agency_hub_core/ui";
import { stepFailure, useCustomCreate, useCustomTakers } from "./data";
import { PriceField, TakerField, takerChoice } from "./facts-banners";
import { millsOfDollars } from "./facts-words";
import "./customs.css";

/**
 * «Записать кастом» for a fan of a page (`/frame/custom`, package R5): the page and the fan come from the extension's fan
 * panel, so no page list is read; with no fan named the person writes one.
 */
export function RecordFromSaleModal({ page, fan: initialFan, fanName, onRecorded, onClose }: {
  page: string;
  fan: string;
  /** How the fan panel names the fan: shown instead of his number. */
  fanName?: string;
  /** Recorded: the frame tells the extension, and the fan panel shows the order at once. */
  onRecorded: (code: string) => void;
  onClose: () => void;
}) {
  const create = useCustomCreate();
  const [task, setTask] = useState("");
  const [price, setPrice] = useState("");
  const [amount, setAmount] = useState("");
  const [fan, setFan] = useState(initialFan);
  const [taker, setTaker] = useState<string | null>(null);
  const takers = useCustomTakers(page, undefined);
  const [failure, setFailure] = useState<string | null>(null);
  const priceMills = millsOfDollars(amount);
  const ready = task.trim() !== "" && page !== "" && priceMills !== undefined;
  const submit = () => {
    if (!ready || create.isPending) return;
    const card: CustomOrderCard = { task: task.trim(), ...(price.trim() ? { price: price.trim() } : {}) };
    // The agreed total, when the person names it: what «оплачен» is measured by. «Принял»: the one chosen, else Hub's default.
    const acceptedBy = takerChoice(taker, takers.data);
    create.mutate({
      pageLabel: page,
      ...(fan.trim() ? { fan: fan.trim() } : {}),
      card,
      ...(priceMills !== null ? { priceMills } : {}),
      ...(acceptedBy === null ? {} : { acceptedBy }),
    }, {
      onSuccess: (detail) => {
        toast.success(`Записан ${detail.order.code}`);
        onRecorded(detail.order.code);
      },
      onError: (error) => setFailure(stepFailure(error)),
    });
  };
  return (
    <Modal
      title="Записать кастом"
      onClose={onClose}
      explicitCloseOnly={create.isPending || task !== ""}
      actions={(
        <>
          <Button onClick={onClose} disabled={create.isPending}>Отмена</Button>
          <Button variant="primary" loading={create.isPending} disabled={!ready} onClick={submit}>Записать</Button>
        </>
      )}
    >
      <div className="cus-form">
        <KeyValue items={[
          { label: "Страница", value: <PageLabel label={page} /> },
          ...(fan !== "" ? [{ label: "Фан", value: fanName ?? fan }] : []),
        ]} />
        {initialFan === "" && (
          <Field label="Фан" hint="Ссылка на профиль, ник или номер">{(control) => <TextInput {...control} value={fan} onChange={(event) => setFan(event.target.value)} />}</Field>
        )}
        <Field label="Что снять">{(control) => <Textarea {...control} rows={4} value={task} onChange={(event) => setTask(event.target.value)} />}</Field>
        <Field label="Цена, как договорились" hint="Например: 100$ тир Master + 50$">{(control) => <TextInput {...control} value={price} onChange={(event) => setPrice(event.target.value)} />}</Field>
        <PriceField value={amount} onChange={setAmount} />
        <TakerField takers={takers.data} pending={takers.isPending && page !== ""} value={taker} onChange={setTaker} />
        {failure && <Notice tone="danger">{failure}</Notice>}
      </div>
    </Modal>
  );
}
