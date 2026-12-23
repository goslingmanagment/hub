import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import type { Bridge, Extra, Ready, State } from "./bridge.js";
import { ReportView } from "./report/index.js";

/** The state of the program, asked again after every change and once a second for the running times. */
function useProgram(bridge: Bridge): State | undefined {
  const [state, setState] = useState<State>();
  useEffect(() => {
    let live = true;
    const pull = () => void bridge.State().then((next) => { if (live) setState(next); }, () => undefined);
    pull();
    const stop = bridge.onChange(pull);
    const timer = setInterval(pull, 1000);
    return () => { live = false; stop(); clearInterval(timer); };
  }, [bridge]);
  return state;
}

/** The bytes of one report. They never change, and an answer about another one is dropped. */
function useSource(bridge: Bridge, id: string): string {
  const [report, setReport] = useState({ id: "", source: "" });
  useEffect(() => {
    let live = true;
    if (id !== "") void bridge.Report(id).then((next) => { if (live) setReport(next); }, () => undefined);
    return () => { live = false; };
  }, [bridge, id]);
  return report.id === id ? report.source : "";
}

/** A short answer to a button, gone after a few seconds. */
function useNote(): [string, (text: string) => void] {
  const [note, setNote] = useState({ text: "", at: 0 });
  useEffect(() => {
    if (note.text === "") return;
    const timer = setTimeout(() => setNote({ text: "", at: 0 }), 5000);
    return () => clearTimeout(timer);
  }, [note]);
  return [note.text, useCallback((text: string) => setNote({ text, at: Date.now() }), [])];
}

export function App({ bridge }: { bridge: Bridge }) {
  const state = useProgram(bridge);
  const [note, say] = useNote();
  /** The report somebody has chosen or begun to read; empty: whichever is the newest. */
  const [picked, setPicked] = useState("");
  const reports = state?.reports ?? [];
  const shown = reports.find((one) => one.id === picked) ?? reports[0];
  const source = useSource(bridge, shown?.id ?? "");
  const [tab, setTab] = useState<"report" | "journal">("report");
  const [question, setQuestion] = useState<Extra>();
  if (state === undefined) return null;

  const answer = (call: Promise<string>) => void call.then((text) => { if (text !== "") say(text); }, () => undefined);
  const choose = (extra: Extra) => {
    if (extra.ask !== "") setQuestion(extra);
    else answer(bridge.RunExtra(extra.id, false));
  };
  const ready = shown !== undefined && source !== "";
  /** The next report must not replace the one being read. */
  const hold = () => { if (tab === "report" && shown !== undefined && picked !== shown.id) setPicked(shown.id); };

  return (
    <div className="page">
      {state.update !== "" && (
        <div className="update">
          <p>{state.update}. Текущая продолжит работать.</p>
          <button type="button" onClick={() => answer(bridge.OpenUpdate())}>Открыть страницу загрузки</button>
        </div>
      )}
      <Status state={state} />
      <div className="actions">
        <button type="button" className="main" disabled={state.busy} onClick={() => void bridge.Check()}>Проверить сейчас</button>
        <button type="button" disabled={state.fault} onClick={() => void bridge.Fault()}>Сбой сейчас</button>
        {state.step === 0 && <button type="button" disabled={state.busy} onClick={() => void bridge.CompareVPN()}>{state.wizardButton}</button>}
        <Extras list={state.extras} disabled={state.busy} onChoose={choose} />
      </div>
      {state.step > 0 && <Wizard state={state} onNext={() => void bridge.CompareVPN()} onTunnel={() => void bridge.TryTunnel()} />}
      {state.asksForCode && <Code bridge={bridge} say={say} />}
      <Tabs tab={tab} onTab={setTab}>
        <button type="button" disabled={!ready} onClick={() => { if (shown) answer(bridge.CopyJSON(shown.id)); }}>Скопировать JSON</button>
        <button type="button" disabled={!ready} onClick={() => { if (shown) answer(bridge.SaveJSON(shown.id)); }}>Сохранить .json</button>
      </Tabs>
      {tab === "report" && shown !== undefined && <Picker reports={reports} shown={shown} picked={picked} onPick={setPicked} />}
      <main
        className="body" id="panel" role="tabpanel" aria-labelledby={`tab-${tab}`} tabIndex={0} key={tab === "report" ? shown?.id ?? "" : tab}
        onPointerDown={hold} onWheel={hold} onKeyDown={hold}
      >
        {tab === "report" ? <Report source={ready ? source : ""} waiting={shown !== undefined} /> : <Journal entries={state.journal} />}
      </main>
      <footer className="foot">
        <p role="status">{note === "" ? state.delivery : note}</p>
        <p>Версия {state.version}</p>
      </footer>
      {question !== undefined && (
        <Question
          text={question.ask}
          onNo={() => setQuestion(undefined)}
          onYes={() => { setQuestion(undefined); answer(bridge.RunExtra(question.id, true)); }}
        />
      )}
    </div>
  );
}

/** The pulse of the program's icon. While Hub is silent, it is a flat line. */
function Status({ state }: { state: State }) {
  const about = [state.preset, state.subject, state.ticket === "" ? "" : `код ${state.ticket}`].filter(Boolean).join(" · ");
  return (
    <header className="status" data-tone={state.tone}>
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <rect width="100" height="100" rx="22" />
        <path pathLength="100" d={state.tone === "fail" ? "M13 55h74" : "M13 55h18l11-30 15 53 10-23h20"} />
      </svg>
      <div>
        <h1>{state.status}</h1>
        {about !== "" && <p>{about}</p>}
      </div>
    </header>
  );
}

/** Moves the menu left when it would stick out of the window. */
function keepInside(menu: HTMLElement | null) {
  if (menu !== null) menu.style.left = `${Math.min(0, window.innerWidth - 20 - menu.getBoundingClientRect().right)}px`;
}

function Extras({ list, disabled, onChoose }: { list: Extra[]; disabled: boolean; onChoose: (extra: Extra) => void }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const shown = open && !disabled;
  useEffect(() => {
    if (!shown) return;
    root.current?.querySelector<HTMLButtonElement>(".menu button:enabled")?.focus();
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [shown]);
  const keys = (event: KeyboardEvent) => {
    if (!shown) return;
    if (event.key === "Escape") {
      setOpen(false);
      button.current?.focus();
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const items = [...(root.current?.querySelectorAll<HTMLButtonElement>(".menu button:enabled") ?? [])];
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    }
  };
  return (
    <div className="extras" ref={root} onKeyDown={keys}>
      <button type="button" ref={button} disabled={disabled} aria-expanded={shown} aria-haspopup="menu" onClick={() => setOpen(!open)}>
        Другие проверки
      </button>
      {shown && (
        <div className="menu" role="menu" ref={keepInside}>
          {list.map((extra) => (
            <button key={extra.id} type="button" role="menuitem" disabled={!extra.enabled} onClick={() => { setOpen(false); onChoose(extra); }}>
              {extra.title}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Wizard({ state, onNext, onTunnel }: { state: State; onNext: () => void; onTunnel: () => void }) {
  const offer = state.tunnelButton !== "";
  return (
    <section className="panel" aria-label="Сравнение до и после VPN">
      <ol className="wizard">
        <li aria-current={state.step === 1 && !state.stepWait ? "step" : undefined} data-done={state.step > 1 || state.stepWait}>Сеть сейчас</li>
        <li aria-current={state.stepWait ? "step" : undefined} data-done={state.step > 1}>Переключите VPN</li>
        <li aria-current={state.step === 2 ? "step" : undefined}>Сеть после</li>
      </ol>
      {offer && (
        <div className="actions">
          <button type="button" className="main" onClick={onTunnel}>{state.tunnelButton}</button>
          <button type="button" onClick={onNext}>{state.wizardButton}</button>
        </div>
      )}
      {state.stepWait && <button type="button" className="main" onClick={onNext}>{state.wizardButton}</button>}
    </section>
  );
}

function Code({ bridge, say }: { bridge: Bridge; say: (text: string) => void }) {
  const [text, setText] = useState("");
  const [wrong, setWrong] = useState("");
  const done = (call: Promise<string>) => void call.then((problem) => {
    setWrong(problem);
    if (problem === "") {
      setText("");
      say("Код принят");
    }
  }, () => undefined);
  return (
    <form className="panel code" onSubmit={(event) => { event.preventDefault(); done(text.trim() === "" ? bridge.PasteCode() : bridge.UseCode(text)); }}>
      <label htmlFor="code">Код из ссылки</label>
      <input
        id="code" value={text} placeholder="CGD-XXXX-XXXX-XXXX" autoComplete="off" spellCheck={false}
        aria-invalid={wrong !== ""} aria-describedby={wrong === "" ? undefined : "code-wrong"}
        onChange={(event) => { setText(event.target.value); setWrong(""); }}
      />
      <button type="submit">{text.trim() === "" ? "Вставить" : "Применить"}</button>
      {wrong !== "" && <p id="code-wrong" role="alert">{wrong}</p>}
    </form>
  );
}

const TABS = [["report", "Отчёт"], ["journal", "Журнал"]] as const;

function Tabs({ tab, onTab, children }: { tab: string; onTab: (tab: "report" | "journal") => void; children: React.ReactNode }) {
  const list = useRef<HTMLDivElement>(null);
  const keys = (event: KeyboardEvent) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const other = tab === "report" ? "journal" : "report";
    onTab(other);
    list.current?.querySelector<HTMLButtonElement>(`#tab-${other}`)?.focus();
  };
  return (
    <div className="bar">
      <div className="tabs" role="tablist" ref={list} onKeyDown={keys}>
        {TABS.map(([id, title]) => (
          <button key={id} id={`tab-${id}`} type="button" role="tab" aria-controls="panel" aria-selected={tab === id} tabIndex={tab === id ? 0 : -1} onClick={() => onTab(id)}>
            {title}
          </button>
        ))}
      </div>
      <div className="tools">{children}</div>
    </div>
  );
}

/** Every report of this window. The first line follows the newest one, the others stay put. */
function Picker({ reports, shown, picked, onPick }: { reports: Ready[]; shown: Ready; picked: string; onPick: (id: string) => void }) {
  const newer = picked === shown.id && reports[0]?.id !== shown.id;
  return (
    <div className="picker">
      <label htmlFor="which">Отчёт</label>
      <select id="which" value={picked === shown.id ? picked : ""} onChange={(event) => onPick(event.target.value)}>
        <option value="">Самый новый: {reports[0]?.title}</option>
        {reports.map((one) => <option key={one.id} value={one.id}>{one.title}</option>)}
      </select>
      {newer && <button type="button" onClick={() => onPick("")}>Есть новый, показать</button>}
      <p>{shown.where}. <span title={shown.sha256}>SHA-256 {shown.sha256.slice(0, 12)}…</span></p>
    </div>
  );
}

function Report({ source, waiting }: { source: string; waiting: boolean }) {
  const report = useMemo<unknown>(() => {
    try { return JSON.parse(source); } catch { return undefined; }
  }, [source]);
  if (source === "" && waiting) return null; // on its way from the program
  if (source === "") return <p className="hint">Отчёта пока нет. Он появится после первой проверки.</p>;
  return (
    <>
      <p className="hint">Это весь отчёт целиком, до последнего байта. Кроме него в запросе уходит только код из вашей ссылки.</p>
      <ReportView report={report} source={source} />
    </>
  );
}

function Journal({ entries }: { entries: State["journal"] }) {
  if (entries.length === 0) return <p className="hint">Первые результаты появятся через минуту.</p>;
  return (
    <ol className="journal">
      {entries.map((entry, i) => (
        <li key={entries.length - i}>
          <time>{entry.at}</time>
          <div>{entry.lines.map((line, j) => <p key={j}>{line}</p>)}</div>
        </li>
      ))}
    </ol>
  );
}

function Question({ text, onYes, onNo }: { text: string; onYes: () => void; onNo: () => void }) {
  const box = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (box.current?.open === false) box.current.showModal(); }, []);
  return (
    <dialog ref={box} className="question" aria-describedby="question" onCancel={onNo}>
      <p id="question">{text}</p>
      <div className="actions">
        <button type="button" className="main" onClick={onYes}>Да, начать</button>
        <button type="button" onClick={onNo} autoFocus>Нет</button>
      </div>
    </dialog>
  );
}
