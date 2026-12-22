import { randomUUID } from "node:crypto";

import type { ConnectivityReportV1 } from "@agency_hub_core/contracts";

/** A whole report of ChatGoose Doctor: an outage that ended, one failed check, one state of the machine. */
export function connectivityReport(over: Partial<ConnectivityReportV1> = {}): ConnectivityReportV1 {
  return {
    schemaVersion: 1,
    suite: "session",
    preset: "outage",
    trigger: "auto",
    run: { episodeId: randomUUID(), phase: "closed", startedAt: "2026-12-22T10:00:00Z", endedAt: "2026-12-22T10:01:30Z" },
    app: { name: "ChatGoose Doctor", version: "0.1.0", ui: "win32", platform: "windows", os: "Windows 11 26H2", arch: "amd64" },
    clock: { status: "ok", offsetMs: 120, utcOffsetMin: 180 },
    verdicts: [{ code: "volume_cut", status: "fail", title: "Соединение рвётся после 16 КиБ", checks: ["net.in64k"] }],
    checks: [{
      type: "net.in64k", v: 1, group: "network", title: "64 КиБ с сервера", target: "gosling-agency.ru", snapshot: "before",
      status: "fail", summary: "Обрыв на 16384 байтах", startedAt: "2026-12-22T10:00:05Z", ms: 5_012.5,
      fields: [
        { key: "bytes", label: "Получено", value: 16_384, unit: "Б", kind: "bytes", tone: "bad" },
        { key: "exit_ip", label: "Внешний адрес", value: "198.51.100.10", kind: "ip", tone: "neutral" },
      ],
      error: { code: "read_timeout", message: "тишина 5 с" },
    }],
    snapshots: [{
      id: "before", label: "До VPN", takenAt: "2026-12-22T10:00:00Z",
      fields: [{ key: "dns", label: "DNS", value: ["192.168.1.1", "1.1.1.1"], kind: "ip", tone: "neutral" }],
    }],
    diffs: [],
    events: [{ at: "2026-12-22T09:59:58.500+03:00", type: "os.route_changed", text: "Сменился маршрут" }],
    truncated: false,
    ...over,
  };
}
