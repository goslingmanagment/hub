import type { Bridge, State } from "./bridge.js";

/*
 * The page without the program: `pnpm dev`, then
 * http://localhost:5173/?state=ok|outage|wizard|nocode|empty&report=network|ab_vpn|…&update
 */
const samples = import.meta.glob<string>("../../testdata/*.json", { query: "?raw", import: "default", eager: true });
const query = new URLSearchParams(location.search);
const name = query.get("state") ?? "ok";
const source = samples[`../../testdata/${query.get("report") ?? "network"}.json`] ?? "";

const state: State = {
  version: "1.0.0",
  subject: "Тестовый чаттер",
  preset: "Дежурство",
  ticket: "CGD-TEST…",
  asksForCode: false,
  status: "Связь есть. Дежурю с 10:00. Обрывов: 0. Превью догружаются целиком",
  tone: "ok",
  busy: false,
  step: 0,
  stepWait: false,
  wizardButton: "До и после VPN",
  extras: [
    { id: "stream", title: "Поток, тишина и скорость (2 минуты, до 11 МБ)", ask: "", enabled: true },
    { id: "stream_long", title: "Долгая тишина (до 4 минут)", ask: "Проверка займёт до четырёх минут, и всё это время остальные проверки ждут. Дежурство продолжается. Начать?", enabled: true },
    { id: "vpnprobe", title: "Проба наших VPN без подключения (минута на сервер)", ask: "", enabled: false },
  ],
  delivery: "Отправлено в Hub в 10:04",
  journal: [
    { at: "10:04", lines: ["Сеть в порядке", "Hub отвечает за 48 мс, обрывов по объёму нет"] },
    { at: "10:02", lines: ["Закончилось. Длилось 1 мин 12 с", "Hub не отвечал: соединение открывалось, ответ не приходил"] },
  ],
  report: 1,
  update: query.has("update") ? "Вышла новая версия 1.1.0" : "",
};

const change: Record<string, Partial<State>> = {
  outage: { status: "Обрыв: Hub не отвечает 1 мин 12 с", tone: "fail", delivery: "Ещё не отправлено: 2. Повторяю сам" },
  wizard: { status: "Теперь включите или выключите VPN. Я сам замечу и проверю снова", tone: "work", busy: true, step: 1, stepWait: true, wizardButton: "Проверить второй шаг" },
  nocode: { subject: "", ticket: "", asksForCode: true, delivery: "Готовых отчётов: 1. Вставьте код из ссылки, и я их отправлю" },
  empty: { status: "Проверяю сеть…", tone: "work", busy: true, journal: [], report: 0, delivery: "Код принят, отчётов ещё нет" },
};
Object.assign(state, change[name]);

const nothing = () => Promise.resolve();
export const pretend: Bridge = {
  State: () => Promise.resolve({ ...state }),
  Report: () => Promise.resolve({ number: state.report, source }),
  Check: nothing,
  Fault: nothing,
  CompareVPN: nothing,
  RunExtra: () => Promise.resolve(""),
  UseCode: () => Promise.resolve("Это не похоже на код из ссылки. Он выглядит так: CGD, затем три группы по четыре знака."),
  PasteCode: () => Promise.resolve("Это не похоже на код из ссылки. Он выглядит так: CGD, затем три группы по четыре знака."),
  Copy: () => Promise.resolve("Отчёт скопирован"),
  Save: () => Promise.resolve("Отчёт сохранён"),
  OpenUpdate: () => Promise.resolve(""),
  onChange: () => () => undefined,
};
