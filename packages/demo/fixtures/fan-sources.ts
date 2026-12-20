import { demoFans, demoFanProfile } from "../world.ts";
import type { DemoHandlers } from "../core.ts";
import { demoError, hoursAgo, iso } from "../core.ts";
import { fanSourceViewSchema, type FanSourceMessage, type FanSourceRow, type FanSourceView } from "@agency_hub_core/contracts";

const source = { binding: 12, title: "Reddit · Studio", account: "miahart.vip", pageLabel: "mia-vip-of" };
const profiles = demoFans(source.pageLabel);
const authors = ["Лев", "Майя", "Павел"];
const epoch = new Date();
const at = (hours: number) => iso(hoursAgo(epoch, hours));
const people = Array.from({ length: 68 }, (_, index) => {
  const id = index + 1, started = at(84 + index * 6), sender = authors[index % authors.length]!;
  const fan = profiles[index]!;
  const profile = demoFanProfile(fan);
  const name = profile.displayName ?? profile.username ?? fan.platformUserId;
  const group = id === 1 ? "reply" : id === 2 ? "check" : "lead";
  const version = id.toString(16).padStart(32, "0");
  const messages: FanSourceMessage[] = [];
  function add(text: string, kind: FanSourceMessage["kind"], age: number) {
    messages.push({ ref: String(messages.length + 1), kind, text, at: at(age), sender: kind === "hi" || kind === "us" ? sender : null,
      media: [], tipText: "", tipMills: null, priceMills: null, reply: null });
  }
  if (id % 8) add(`Hi ${name}! How’s your week going?`, "hi", 83 + index * 6);
  if (id % 8 && id % 4) {
    add("Pretty good! I just found your page.", "fan", 54);
    add("Welcome! What caught your eye?", "us", 49);
    add("I loved the mountain photos. Was it a long trip?", "fan", 46);
    add("A weekend in the mountains, my first time hiking there.", "us", 43);
    add(id === 1 ? "Are the landscape prints available in a larger size?" : "Thanks! Do you have any other sets?", "fan", 2 + index / 2);
    if (id % 3 === 2) add("Yes, I have a whole travel series.", "us", 1);
  }
  const last = messages.at(-1), paid = id % 5 === 2 && messages.length > 1;
  const row: FanSourceRow = {
    id, ref: fan.platformUserId, number: id, name, handle: profile.username ?? "", status: null, version, started, linked: started,
    archiveBehind: false,
    closed: id % 9 === 0 ? at(0.5) : null, basis: id % 6 === 0 ? "multi" : "single", online: at(index / 10),
    incoming: messages.filter((m) => m.kind === "fan").length, outgoing: messages.filter((m) => m.sender).length,
    before: 0, messages: messages.length, last: last?.at ?? null, lastIn: messages.findLast((m) => m.kind === "fan")?.at ?? null,
    side: last?.kind === "fan" ? "fan" : last?.kind === "us" ? "us" : last ? "hi" : null, sender: last?.sender ?? null,
    firstHi: !!last, firstSender: last ? sender : null, firstOut: messages[0]?.at ?? null, payments: paid ? 1 : 0,
    netMills: paid ? 16800 : 0, lastPaid: paid ? at(45) : null, arrival: [sender], next: [authors[(index + 1) % authors.length]!],
    reviewedAt: id <= 3 ? at(0.1) : null, analysisOrigin: id <= 3 ? "review" : "automatic",
    waitingSince: last?.kind === "fan" ? last.at : null,
    analysis: id <= 3 ? {
      group, rank: id, title: ["Вопрос о размере фото", "Уточнить состав серии", "Сверить доступ к серии"][index]!,
      reason: id === 1 ? "Фан спросил, можно ли заказать печать в большем формате. Ответа в архиве пока нет." : "Фан спросил про другие серии. Состав пока не уточнили.",
      action: id === 1 ? "Уточнить доступные размеры перед ответом." : "Проверить, какие подборки доступны.",
      evidence: [{ ref: "4", label: "О поездке" }, { ref: "6", label: "Вопрос фана" }],
    } : last?.kind === "fan" ? {
      group: "reply", rank: 12, title: "Вопрос без личного ответа",
      reason: "Фан спросил о других сериях. После вопроса в архиве нет личного ответа.",
      action: "Проверить вопрос в контексте беседы.", evidence: [{ ref: last.ref, label: "Вопрос фана" }],
    } : {
      group: !last ? "first" : last.kind === "hi" ? "quiet" : "rest", rank: 0,
      title: !last ? "Первого контакта пока не видно" : last.kind === "hi" ? "Только приветствие" : "Последнее сообщение от нас",
      reason: !last ? "В периоде нет личных сообщений." : "Ответа от фана пока нет.",
      action: !last ? "Проверить доступность чата." : "Дождаться реакции.",
      evidence: last ? [{ ref: last.ref, label: "Последнее сообщение" }] : [],
    },
  };
  return { row, messages };
});
let view: FanSourceView = { revision: 0, preferences: { seen: {}, stars: [], lists: [], notes: {} } };

export const fanSourceHandlers: DemoHandlers = {
  fanSources: () => ({ sources: [source] }),
  fanSourceList: ({ now }) => ({ source, asOf: iso(now), walkedAt: at(1),
    roster: { cadenceSeconds: 21600, state: "ready" }, dialogs: { at: at(0.2), cadenceSeconds: 21600, state: "ready" },
    rows: people.map((p) => p.row), view }),
  fanSourceHistory: ({ params }) => {
    const p = people.find((f) => f.row.id === Number(params.member));
    if (!p) return demoError(404, "not_found", "No such member");
    const { row, messages } = p;
    return { member: row.id, version: row.version, periods: [{ started: row.started, closed: row.closed }], messages,
      payments: row.lastPaid ? [{ at: row.lastPaid, tip: false, netMills: row.netMills }] : [] };
  },
  fanSourceSaveView: ({ body }) => {
    const submitted = fanSourceViewSchema.parse(body);
    if (submitted.revision !== view.revision) return demoError(409, "conflict", "Reload the view");
    view = { ...submitted, revision: view.revision + 1 };
    return view;
  },
};
