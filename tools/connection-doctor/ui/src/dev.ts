import type { Bridge, State } from "./bridge.js";

/*
 * The page without the program: `pnpm dev`, then
 * http://localhost:5173/?state=ok|outage|offer|wizard|nocode|spent|empty&report=network|ab_vpn|…&update
 */
const samples = import.meta.glob<string>("../../testdata/*.json", { query: "?raw", import: "default", eager: true });
const query = new URLSearchParams(location.search);
const name = query.get("state") ?? "ok";
const sample = (suite: string) => samples[`../../testdata/${suite}.json`] ?? "";
const first = query.get("report") ?? "network";

const state: State = {
  version: "1.0.0",
  subject: "Тестовый чаттер",
  preset: "Дежурство",
  ticket: "CGD-TEST…",
  asksForCode: false,
  status: "Связь есть. Дежурю с 10:00. Обрывов: 0. Превью догружаются целиком",
  tone: "ok",
  busy: false,
  fault: false,
  step: 0,
  stepWait: false,
  wizardButton: "До и после VPN",
  tunnelButton: "",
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
  reports: [
    { id: first, title: "10:04  ✓ Связь с Hub в порядке", where: "Отправлен в Hub в 10:04", sha256: "5f2b6c0d9a1e4b7788c3d2e1f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1" },
    { id: "previews", title: "10:03  ✗ Превью обрываются, начало сбоя", where: "Hub его не принял. Можно скопировать или сохранить", sha256: "0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5" },
  ],
  update: query.has("update") ? "Вышла новая версия 1.1.0" : "",
};

const change: Record<string, Partial<State>> = {
  outage: { status: "Обрыв: Hub не отвечает 1 мин 12 с", tone: "fail", delivery: "Ещё не отправлено: 2. Повторяю сам" },
  offer: { status: "Сеть запомнил. Проверить VPN-туннель до переключения? Это минута на сервер. Или пропустите этот шаг", tone: "work", busy: true, step: 1, wizardButton: "Пропустить", tunnelButton: "Проверить VPN-туннель" },
  spent: { asksForCode: true, delivery: "Код исчерпан, Hub по нему отчёты больше не берёт. Попросите новую ссылку. Готовые отчёты остались в списке" },
  wizard: { status: "Теперь включите или выключите VPN. Я сам замечу и проверю снова", tone: "work", busy: true, step: 1, stepWait: true, wizardButton: "Проверить второй шаг" },
  nocode: { subject: "", ticket: "", asksForCode: true, delivery: "Готовых отчётов: 1. Вставьте код из ссылки, и я их отправлю" },
  empty: { status: "Проверяю сеть…", tone: "work", busy: true, journal: [], reports: [], delivery: "Код принят, отчётов ещё нет" },
};
Object.assign(state, change[name]);

const nothing = () => Promise.resolve();
export const pretend: Bridge = {
  State: () => Promise.resolve({ ...state }),
  Report: (id) => Promise.resolve({ id, source: sample(id) }),
  Check: nothing,
  Fault: nothing,
  CompareVPN: nothing,
  TryTunnel: nothing,
  RunExtra: () => Promise.resolve(""),
  UseCode: () => Promise.resolve("Это не похоже на код из ссылки. Он выглядит так: CGD, затем три группы по четыре знака."),
  PasteCode: () => Promise.resolve("Это не похоже на код из ссылки. Он выглядит так: CGD, затем три группы по четыре знака."),
  CopyJSON: () => Promise.resolve("Отчёт скопирован"),
  SaveJSON: () => Promise.resolve("Отчёт сохранён"),
  OpenUpdate: () => Promise.resolve(""),
  onChange: () => () => undefined,
};
