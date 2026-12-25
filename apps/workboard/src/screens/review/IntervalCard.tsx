import { useRef, useMemo, useState, type ReactNode } from "react";
import { Download, X } from "lucide-react";
import { Button } from "@agency_hub_core/ui";
import { formatTimeOfDay } from "@agency_hub_core/look/format";
import { ruPlural } from "@agency_hub_core/look/plural";
import { edgeClock, day, fmt, secs, exactTime } from "@/shared/format";
import {
  answerOrder,
  duringWait,
  indexed,
  medianPair,
  moving,
  parts,
  partNames,
  tempoParts,
  waitFor,
  type Conversations,
} from "./conversation";
import { path } from "@/shared/ui/Spark";
import { windowStats, scale, type Range } from "./Timeline";
import type { Pulse, Shift } from "./types";
import { useWorkspace } from "./Workspace";
const ink = "#f5f4f4",
  muted = "#aaaab6",
  gray = "#81818f",
  orange = "#ff9768",
  mint = "#69d7ae",
  violet = "#c0a3ff",
  blue = "#89b6fd",
  line = "#34343b",
  box = "#1c1c20";
const partColors = { reply: violet, first: orange, more: blue, tail: mint };
function T({
  x,
  y,
  children,
  size = 15,
  color = muted,
  bold = false,
  end = false,
}: {
  x: number;
  y: number;
  children: ReactNode;
  size?: number;
  color?: string;
  bold?: boolean;
  end?: boolean;
}) {
  return (
    <text
      x={x}
      y={y}
      fontSize={size}
      fontWeight={bold ? 620 : 450}
      fill={color}
      letterSpacing={size > 23 ? -0.8 : -0.16}
      textAnchor={end ? "end" : "start"}
    >
      {children}
    </text>
  );
}
type Props = { p: Pulse; s: Shift; c: Conversations; span: NonNullable<Range>; width: number };
export function IntervalCard({ p, s, c, span, width }: Props) {
  const n = p.points.length,
    [a, b] = span,
    w = windowStats(p, s, span),
    mix = tempoParts(c, p, span);
  const previous = mix.prior ? windowStats(p, s, mix.prior) : undefined;
  const answers = answerOrder(indexed(c.threads, p, span, {}));
  const pair = medianPair(answers.length);
  const space = Math.max(15, Math.ceil((b - a) * 0.8));
  const left = Math.max(0, a - space),
    right = Math.min(n, b + space),
    length = right - left;
  const px = (i: number) => 242 + ((i - left) * 870) / length;
  const stamp = (i: number) => edgeClock(Math.min(p.end, p.start + i * 60000));
  const series = [
    {
      label: "Темп",
      sub: "за " + width + " мин · без Hi",
      color: orange,
      values: moving(p, width, "sent").slice(left, right),
    },
    {
      label: "Медиана",
      sub: "за последние 30 мин",
      color: violet,
      values: p.points.slice(left, right).map((v) => (v[2] >= 5 ? v[1] : null)),
    },
    { label: "В очереди", sub: "ждали ответа", color: mint, values: p.points.slice(left, right).map((v) => v[3] + v[4]) },
  ];
  const views = (v: ReturnType<typeof windowStats>) => [
    fmt((v.pace * width) / 10, 1),
    exactTime(v.median),
    String(v.incoming),
    String(v.maxQueue),
  ];
  const now = views(w),
    was = previous && views(previous);
  const colors = [orange, violet, blue, mint];
  const step = [1, 2, 5, 10, 15, 20, 30, 60, 90, 120, 180, 240].find((v) => length / v <= 8) ?? 240;
  const ticks = [a];
  const addTick = (i: number) => {
    if (!ticks.some((t) => (Math.abs(t - i) * 870) / length < 74)) ticks.push(i);
  };
  addTick(b);
  addTick(left);
  addTick(right);
  for (let i = left + 1; i < right; i++) if ((p.start / 60000 + 180 + i) % step === 0) addTick(i);
  ticks.sort((u, v) => u - v);
  const total = Math.max(...parts.map((k) => Math.max(mix.before?.[k] ?? 0, mix.now[k])), 1);
  return (
    <svg
      width="1184"
      height="824"
      viewBox="0 0 1184 824"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label="Статистика выделенного отрезка без переписки"
      fontFamily="Inter, -apple-system, Helvetica Neue, Arial, sans-serif"
    >
      <rect width="1184" height="824" fill="#121215" />
      <rect x="38" y="29" width="31" height="31" rx="9" fill={orange} />
      {[17, 12, 8].map((h, i) => (
        <rect key={i} x={45 + i * 6.4} y="36" width="4.3" height={h} rx="2.15" fill="#2a160c" />
      ))}
      <T x={80} y={51} size={19} color={ink} bold>
        Workboard
      </T>
      <T x={203} y={51} size={15}>
        /
      </T>
      <T x={226} y={51} size={16}>
        Разбор смены
      </T>
      <T x={1146} y={51} size={16} end>
        {s.personName} · {day(s.reportDate, false, true)} · МСК
      </T>
      <T x={38} y={111} size={39} color={ink} bold>
        {stamp(a)}–{stamp(b)}
      </T>
      <T x={1146} y={106} size={16} end>
        {previous ? "Сравнение с отрезком " + stamp(previous.a) + "–" + stamp(previous.b) : "Отрезок смены"} ·{" "}
        {w.to % 60000 ? "последняя минута неполная" : b - a + " мин"}
      </T>
      <rect x="38" y="136" width="1108" height="391" rx="17" fill={box} stroke={line} />
      {["Темп за " + width + " мин", "Медиана ответа", "Входящие от фанов", "Пик очереди"].map((l, i) => {
        const x = 67 + 270 * i;
        return (
          <g key={l}>
            {i > 0 && <path d={"M" + (x - 22) + " 158v75"} stroke={line} />}
            <circle cx={x + 4} cy="168" r="4" fill={colors[i]} />
            <T x={x + 17} y={173} size={15} color="#cfcfd6">
              {l}
            </T>
            <T x={x} y={207} size={now[i]!.length > 12 ? 22 : 27} color={ink} bold>
              {now[i]}
            </T>
            <T x={x} y={230} size={14}>
              {was
                ? "Ранее  " + was[i]
                : [
                    w.sent + " исх.",
                    w.replies + " " + ruPlural(w.replies, "ответ", "ответа", "ответов"),
                    "В выбранное время",
                    "Ждали ответа",
                  ][i]}
            </T>
          </g>
        );
      })}
      <path d="M66 251H1118" stroke={line} />
      {ticks.map((i, j) => (
        <g key={i}>
          <path d={"M" + px(i) + " 273V480"} stroke="#35353b" strokeDasharray="3 5" />
          <T
            x={px(i) + (j === 0 ? 0 : i === right ? 0 : -20)}
            y={505}
            color={i === a || i === b ? orange : muted}
            bold={i === a || i === b}
            size={13}
            end={i === right}
          >
            {stamp(i)}
          </T>
        </g>
      ))}
      <rect x={px(a)} y={266} height="221" width={px(b) - px(a)} fill={orange} opacity=".065" />
      <path d={"M" + px(a) + " 266v221M" + px(b) + " 266v221"} stroke={orange} opacity=".9" />
      {series.map((v, k) => {
        const y = 275 + k * 74,
          h = scale(Math.max(1, ...v.values.map((x) => x ?? 0)));
        return (
          <g key={k}>
            <T x={66} y={y + 23} size={16} color={v.color} bold>
              {v.label}
            </T>
            <T x={66} y={y + 43} size={13}>
              {v.sub}
            </T>
            <path d={"M242 " + (y + 56) + "H1112"} stroke="#46464d" opacity=".8" />
            <svg x="242" y={y} width="870" height="56" viewBox="0 0 1000 64" preserveAspectRatio="none" overflow="visible">
              <path d={path(v.values, h, length, true)} fill={v.color} fillOpacity=".095" />
              <path
                d={path(v.values, h, length)}
                fill="none"
                stroke={v.color}
                strokeWidth={2.25}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            </svg>
            {v.values.every((x) => x == null) && (
              <T x={255} y={y + 30} size={13}>
                Меньше 5 ответов за окно
              </T>
            )}
          </g>
        );
      })}
      <rect x="38" y="543" width="546" height="222" rx="17" fill={box} stroke={line} />
      <T x={66} y={581} size={20} bold color={ink}>
        Из чего сложился темп
      </T>
      <T x={555} y={580} end size={14}>
        {previous ? "было  →  стало" : "без Hi"}
      </T>
      {parts.map((k, i) => {
        const y = 617 + i * 37,
          v = mix.now[k],
          old = mix.before?.[k];
        return (
          <g key={k}>
            <T x={66} y={y} color="#d5d5db">
              {partNames[k]}
            </T>
            <rect x="268" width="182" y={y - 10} height="7" fill="#313138" rx="3.5" />
            {v > 0 && <rect x="268" width={(182 * v) / total} y={y - 10} height="7" fill={partColors[k]} rx="3.5" />}
            {old != null && old > 0 && (
              <rect x="268" width={(182 * old) / total} y={y + 1} height="3" rx="1.5" fill={gray} />
            )}
            {old != null && (
              <T x={517} y={y} size={15} end>
                {old} →
              </T>
            )}
            <T x={555} y={y} size={16} color={ink} end bold>
              {v}
            </T>
          </g>
        );
      })}
      <rect x="600" y="543" width="546" height="222" rx="17" fill={box} stroke={line} />
      <T x={628} y={581} size={20} color={ink} bold>
        Как получилась медиана
      </T>
      <T x={1118} y={581} size={14} end>
        {w.replies} {ruPlural(w.replies, "ответ", "ответа", "ответов")}
      </T>
      {pair.map((v, i) => {
        const e = answers[v]!,
          y = 619 + i * 64,
          wait = waitFor(e.thread, e.m),
          during = wait ? duringWait(c.threads, e.thread, wait, p) : null;
        return (
          <g key={v}>
            <T x={628} y={y} color={violet} bold>
              № {v + 1}
            </T>
            <T x={705} y={y} color={ink} bold>
              {secs(e.m.reply)}
            </T>
            <T x={1118} y={y} end>
              {formatTimeOfDay(e.m.at)} · {e.thread.page}
            </T>
            {during && (
              <T x={628} y={y + 23} size={14}>
                {during.sent
                  ? "За это время  " +
                    during.sent +
                    " " +
                    ruPlural(during.sent, "исходящее", "исходящих", "исходящих") +
                    " в " +
                    during.others +
                    " " +
                    ruPlural(during.others, "другой чат", "других чата", "других чатов")
                  : "За это время в другие чаты не писали"}
              </T>
            )}
          </g>
        );
      })}
      {!pair.length && (
        <T x={628} y={630}>
          В этом отрезке не было ответов для медианы.
        </T>
      )}
      <path d="M628 724H1118" stroke={line} />
      <T x={628} y={747} size={14} color={violet}>
        {pair.length === 2 ? "Среднее двух центральных ответов" : pair.length ? "Центральный ответ" : "Медиана"}
      </T>
      <T x={1118} y={747} size={16} color={ink} end bold>
        {exactTime(w.median)}
      </T>
      <T x={40} y={799} size={13}>
        Первые исходящие — чаттер написал первым в эту смену. Приветствия Hi и рассылки исключены.
      </T>
      <T x={1145} y={799} size={13} end>
        Данные Hub · {day(p.asOf)} {formatTimeOfDay(p.asOf)}
      </T>
    </svg>
  );
}
export function SaveInterval(props: Props & { whole?: boolean }) {
  const title = props.whole ? "Карточка смены" : "Карточка отрезка";
  const { toast } = useWorkspace(),
    ref = useRef<HTMLDialogElement>(null);
  const [visible, show] = useState(false);
  const { s, p, c, width, span } = props;
  const graphic = useMemo(
    () => (visible ? <IntervalCard s={s} p={p} c={c} width={width} span={span} /> : null),
    [s, p, c, span, visible, width],
  );
  function download() {
    const el = ref.current?.querySelector('svg[viewBox="0 0 1184 824"]');
    if (!el) return;
    const blob = new Blob([new XMLSerializer().serializeToString(el)], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob),
      link = document.createElement("a");
    link.href = url;
    link.download =
      "Workboard-" +
      s.reportDate +
      "-" +
      formatTimeOfDay(p.start).replace(":", "") +
      (props.whole ? "" : "-" + span.join("-")) +
      ".svg";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    ref.current?.close();
    toast(title + " подготовлена");
  }
  return (
    <>
      <button
        className="cIco cSave"
        onClick={() => {
          show(true);
          ref.current?.showModal();
        }}
        aria-label={title}
        title={title + " без текста и сумм"}
      >
        <Download />
      </button>
      <dialog
        ref={ref}
        className="cImage"
        aria-label={title}
        onClose={() => show(false)}
        onClick={(e) => {
          if (e.target === ref.current) ref.current.close();
        }}
      >
        <div>
          <div>
            <h2 className="ui-card__title">{title}</h2>
            <button className="cIco" onClick={() => ref.current?.close()} aria-label="Закрыть карточку">
              <X />
            </button>
          </div>
          {graphic}
          <div>
            <small>Без текста, имён фанов и сумм</small>
            <Button variant="primary" icon={Download} onClick={download}>Сохранить SVG</Button>
          </div>
        </div>
      </dialog>
    </>
  );
}
