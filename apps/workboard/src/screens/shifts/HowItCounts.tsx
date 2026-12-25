import { Disclosure } from "@agency_hub_core/ui";
import { formatDay, formatDuration } from "@agency_hub_core/look/format";
import {
  CHATTER_SHIFT_CLOSED_GRACE_MINUTES,
  CHATTER_SHIFT_EDGE_NEAR_MINUTES,
  CHATTER_SHIFT_END_IDLE_MINUTES,
  CHATTER_SHIFT_IDLE_PAUSE_MINUTES,
  CHATTER_SHIFT_MIN_MESSAGES,
  CHATTER_SHIFT_MIN_WORKED_MINUTES,
  CHATTER_SHIFT_PAGE_MIN_MESSAGES,
  CHATTER_SHIFT_PIECE_MIN_MESSAGES,
} from "@agency_hub_core/contracts";
import { METRICS } from "@/shared/metrics";
import { OUTLIER } from "@/shared/shiftNorms";

/**
 * «Как это считается» at the bottom of Смены: the rules of the console's
 * «Заработок» (TeamShiftsPage HowItCounts), shorter, plus the journal's
 * quality columns — the review's own definitions (shared/metrics) — and their marks.
 */
/** A definition after a label and a colon: its first letter small. */
function lower(text: string): string {
  return `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

export function HowItCounts({ page, ruleFrom }: { page: string | null; ruleFrom: string | null }) {
  return (
    <Disclosure summary="Как это считается">
      <div className="shifts-how wb-readable">
        <p>
          <b>Смена</b> — по расширению ChatGoose: от первого действия чаттера на странице (клавиша, клик, прокрутка) до
          {" "}{formatDuration(CHATTER_SHIFT_END_IDLE_MINUTES)} без действий. Перерыв внутри своего слота по графику считается паузой,
          сколько бы он ни длился: одна смена на слот. Hub автоматически засчитывает смену от
          {" "}{formatDuration(CHATTER_SHIFT_MIN_WORKED_MINUTES)} и {CHATTER_SHIFT_MIN_MESSAGES} сообщений. Короткая смена тоже сохраняется,
          если сдать отчёт до её окончания. Иначе это заход, его здесь нет.
          Кусок работы ближе {formatDuration(CHATTER_SHIFT_EDGE_NEAR_MINUTES)} к смене — её часть, если в нём есть сообщение; заход до смены
          от {CHATTER_SHIFT_PIECE_MIN_MESSAGES} сообщений — её начало.
          Первые {CHATTER_SHIFT_IDLE_PAUSE_MINUTES} минут без действий — работа, дальше пауза; с закрытым расширением работа кончается
          через {CHATTER_SHIFT_CLOSED_GRACE_MINUTES} мин после закрытия. «Отработал» — смена без пауз.
          Смена относится к дню, на который приходится большая её часть, как в таблице выплат.
        </p>
        <p>
          <b>Продажи</b> — деньги после комиссии на страницах, где чаттер за смену написал от {CHATTER_SHIFT_PAGE_MIN_MESSAGES} сообщений.
          Если страницу вели двое, продажа у того, кто последним писал фану; если никто из них не писал — у обоих. Продажи,
          которые не держала ни одна смена, — «вне смен» у заголовка сетки. В строке
          «Вся команда» каждая продажа одна. «В час» — продажи на отработанное время без пауз. Проценты — к такому же
          периоду прямо перед выбранным; у идущей недели — к прошлой на это же время.
        </p>
        {ruleFrom !== null && (
          <p>
            <b>С {formatDay(ruleFrom)}</b> продажа считается по одному правилу, как в отчётах смен: PPV — тому, кто его отправил (купили в
            чужую смену — в его следующую смену, до 7 дней); чаевые под постом и Campaign — в общак; остальное — смене, которая держала
            страницу, а если держали двое — тому, кто последним писал фану, иначе тому, чей слот графика идёт, иначе продажа ждёт вашего
            решения. Каждая продажа засчитана одной смене. Смена с этого дня относится к дате отчёта: к дню начала, а начатая меньше чем за
            два часа до полуночи и в основном после неё — к следующему дню. Общак, ждущие смены отправителя и решения — во «вне смен».
          </p>
        )}
        <p>
          Три числа качества считаются так же, как в разборе смены, и у одной смены везде одинаковы
          {page ? ". С выбранной страницей они — по всей смене, на всех её страницах" : ""}:
        </p>
        <ul className="shifts-how__terms">
          <li><b>{METRICS.reply.label}</b> — {lower(METRICS.reply.hint)}</li>
          <li><b>{METRICS.unanswered.label}</b> — {lower(METRICS.unanswered.hint)} У идущей смены — те, кто ждёт сейчас.</li>
          <li><b>{METRICS.aiUnedited.label}</b> — {lower(METRICS.aiUnedited.hint)}</li>
        </ul>
        <p>
          <b>Выделено</b> то, что заметно хуже обычной смены всей команды за этот период (на всех страницах): ответ вдвое
          дольше обычного и дольше {OUTLIER.replyFloorSeconds / 60} минут; без ответа к концу вдвое больше обычного и от
          {" "}{OUTLIER.unansweredFloor}; ИИ без правки на {Math.round(OUTLIER.aiAbovePoints * 100)} пунктов выше обычного и
          от {Math.round(OUTLIER.aiFloor * 100)} %.
        </p>
        <p>Это ориентир, а не основание для оплаты: платят по отчётам смен, которые чаттеры отправляют в «Отчётность» (ledger агентства).</p>
      </div>
    </Disclosure>
  );
}
