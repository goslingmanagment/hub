import { useMemo, useState, type KeyboardEvent, type MouseEvent } from "react";
import { formatTimeOfDay } from "@agency_hub_core/look/format";
import { secs } from "@/shared/format";
import { medianPair, minuteOf, type Moment } from "./conversation";
import type { Pulse } from "./types";

/** Up to this many answers each is a button of its own; more of them would be thinner than a pointer. */
const APART = 120;

type Props = {
  p: Pulse;
  /** By length, the shortest first. */
  answers: Moment[];
  selected?: Moment | undefined;
  choose: (item: Moment) => void;
};

/** The answers by length, a bar each: the middle ones and the chosen one are marked, any of them opens its conversation. */
export function AnswerRug(props: Props) {
  return props.answers.length > APART ? <AnswerLine {...props} /> : <AnswerButtons {...props} />;
}

const longest = (answers: Moment[]) => Math.max(1, Math.log1p(answers[answers.length - 1]!.m.reply!));
const heightOf = (a: Moment, top: number) => 12 + (88 * Math.log1p(a.m.reply!)) / top;
const nameOf = (p: Pulse, a: Moment, i: number) =>
  "Ответ " + (i + 1) + " · " + secs(a.m.reply) + " · " + formatTimeOfDay(p.start + minuteOf(p, a.m.at) * 60000);

function AnswerButtons({ p, answers, selected, choose }: Props) {
  const pair = medianPair(answers.length),
    top = longest(answers);
  return (
    <div className="cRug" aria-label="Ответы по длительности">
      {answers.map((a, i) => {
        const label = nameOf(p, a, i);
        return (
          <button
            aria-label={label}
            data-mid={pair.includes(i)}
            aria-pressed={selected?.m === a.m}
            title={label}
            onClick={() => choose(a)}
            key={i}
            tabIndex={answers.length < 40 || pair.includes(i) ? 0 : -1}
          >
            <i style={{ height: heightOf(a, top) + "%" }} />
          </button>
        );
      })}
    </div>
  );
}

/** Hundreds of answers: one drawing. The pointer names the answer under it and a press opens it; the arrows go one by one. */
function AnswerLine({ p, answers, selected, choose }: Props) {
  const count = answers.length,
    pair = medianPair(count),
    top = longest(answers);
  const [under, point] = useState<number | null>(null);
  const bars = useMemo(() => {
    const top = longest(answers);
    return answers.map((a, i) => "M" + (i + 0.075) + " 100V" + (100 - heightOf(a, top)).toFixed(1) + "h.85V100z").join("");
  }, [answers]);
  const chosen = answers.findIndex((a) => a.m === selected?.m),
    current = chosen < 0 ? pair[0]! : chosen,
    pointed = under !== null && under < count ? under : null;
  const at = (e: MouseEvent<HTMLElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(count - 1, Math.floor(((e.clientX - box.left) / Math.max(1, box.width)) * count)));
  };
  const step = (e: KeyboardEvent<HTMLElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const to = {
      ArrowRight: current + 1,
      ArrowUp: current + 1,
      ArrowLeft: current - 1,
      ArrowDown: current - 1,
      PageUp: current + 10,
      PageDown: current - 10,
      Home: 0,
      End: count - 1,
    }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    const next = Math.max(0, Math.min(count - 1, to));
    if (next !== chosen) choose(answers[next]!);
  };
  const mark = (i: number, on: boolean) => (
    <i
      key={i + (on ? "-on" : "")}
      data-on={on || undefined}
      style={{ left: (100 * i) / count + "%", width: 85 / count + "%", height: heightOf(answers[i]!, top) + "%" }}
    />
  );
  return (
    <div
      className="cRug cRugLine"
      role="slider"
      tabIndex={0}
      aria-label="Ответы по длительности. Стрелками можно пройти по одному"
      aria-valuemin={1}
      aria-valuemax={count}
      aria-valuenow={current + 1}
      aria-valuetext={nameOf(p, answers[current]!, current)}
      onKeyDown={step}
      onPointerMove={(e) => point(at(e))}
      onPointerLeave={() => point(null)}
      onClick={(e) => choose(answers[pointed ?? at(e)]!)}
    >
      <svg viewBox={"0 0 " + count + " 100"} preserveAspectRatio="none" aria-hidden>
        <path d={bars} />
      </svg>
      {pair.map((i) => mark(i, false))}
      {chosen >= 0 && mark(chosen, true)}
      {pointed !== null && pointed !== chosen && mark(pointed, true)}
      {pointed !== null && (
        <span style={{ left: "clamp(80px," + (100 * (pointed + 0.5)) / count + "%,100% - 80px)" }}>
          {nameOf(p, answers[pointed]!, pointed)}
        </span>
      )}
    </div>
  );
}
