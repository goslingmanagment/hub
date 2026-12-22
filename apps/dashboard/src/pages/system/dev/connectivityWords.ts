import type { ConnectivityCorrelationState, ConnectivityReportHead, DiagPreset } from "@agency_hub_core/contracts";
import { formatSeconds } from "@/lib/format";

/**
 * «Связь и обрывы» in words. What a report found is the report's own text; here are only the words of what surrounds
 * it: whose program, which computer, how it stands beside the other program's report of the same minute.
 */

export const STATUS_BADGES: Readonly<Record<ConnectivityReportHead["status"], { label: string; badge: string }>> = {
  ok: { label: "Хорошо", badge: "badge badge-success" },
  warn: { label: "Внимание", badge: "badge badge-warning" },
  fail: { label: "Сбой", badge: "badge badge-danger" },
  unknown: { label: "Неясно", badge: "badge badge-off" },
};

export const SOURCE_WORDS: Readonly<Record<ConnectivityReportHead["source"], string>> = {
  doctor: "ChatGoose Doctor",
  chatgoose: "Расширение",
};

export const PLATFORM_WORDS: Readonly<Record<ConnectivityReportHead["platform"], string>> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
  other: "Другая система",
};

export const PHASE_WORDS: Readonly<Record<ConnectivityReportHead["phase"], string>> = {
  open: "Начало сбоя",
  closed: "Конец сбоя",
  manual: "Проверка вручную",
};

export const CORRELATION_WORDS: Readonly<Record<ConnectivityCorrelationState, { label: string; why: string }>> = {
  browser_only: { label: "только в браузере", why: "В ту же минуту ChatGoose Doctor на этом компьютере проверил связь, и она была хорошей: сбой был в самом браузере." },
  both: { label: "и в браузере, и в Doctor", why: "В ту же минуту сбой увидели обе программы: дело не в браузере, а в связи компьютера." },
  possible: { label: "возможно связано", why: "Отчёт другой программы есть рядом по времени, но часы компьютера неточные или Doctor не смог проверить связь. Точно сказать нельзя." },
  no_doctor_data: { label: "нет данных от Doctor", why: "ChatGoose Doctor в эту минуту не проверял связь: был ли сбой только в браузере, неизвестно." },
};

/** Beside a healthy Doctor report «only in the browser» needs its noun: the failure is the other program's. */
export function correlationLabel(head: Pick<ConnectivityReportHead, "source" | "correlation">): string {
  if (head.correlation === null) return "";
  if (head.source === "doctor" && head.correlation.state === "browser_only") return "сбой был только в браузере";
  return CORRELATION_WORDS[head.correlation.state].label;
}

/** A set of checks this table does not know shows its own name. */
const SUITE_WORDS: Readonly<Record<string, string>> = {
  previews: "Превью OnlyMonster",
  network: "Сеть",
  session: "Сторож обрывов",
  stream: "Поток событий Hub",
  ecosystem: "Сайты агентства",
  contentops: "ContentOps",
  ab_vpn: "С VPN и без",
  vpnprobe: "Проба VPN",
};

export function suiteWord(suite: string): string {
  return Object.hasOwn(SUITE_WORDS, suite) ? SUITE_WORDS[suite]! : suite;
}

export const PRESET_WORDS: Readonly<Record<DiagPreset, { label: string; why: string }>> = {
  outage: { label: "Обрывы связи", why: "Превью, сеть и сторож обрывов: программу держат открытой, и она ловит обрыв." },
  chatter: { label: "Чаттер", why: "Сеть, превью, поток событий и сайты агентства." },
  onboarding: { label: "Новичок", why: "То же, что для чаттера: проверить компьютер до первой смены." },
  contentops: { label: "ContentOps", why: "Сеть, ContentOps и сайты агентства." },
  vpn: { label: "VPN", why: "Сравнить связь с VPN и без него и проверить узлы VPN." },
};

export function presetWord(preset: string): string {
  return Object.hasOwn(PRESET_WORDS, preset) ? PRESET_WORDS[preset as DiagPreset].label : preset;
}

export const TICKET_ORIGIN_WORDS = { cli: "с сервера", console: "в консоли", chatgoose: "из расширения" } as const;

/** «1 мин 30 с» is for the report itself; the list needs the size of the outage. An open one has no length yet. */
export function lastedWord(head: Pick<ConnectivityReportHead, "durationSec" | "phase">): string {
  if (head.phase === "manual") return "—";
  return head.durationSec === null ? "ещё идёт" : formatSeconds(head.durationSec);
}
