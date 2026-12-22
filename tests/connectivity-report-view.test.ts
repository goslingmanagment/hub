import { connectivityReportV1Schema, type ConnectivityReportV1 } from "@agency_hub_core/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ReportView } from "../packages/ui/src/console/report/index.ts";

// The owner's console and ChatGoose Doctor's window draw a report with the same files. Its strings come from somebody's
// computer (a proxy's error page, a certificate's issuer): none of them may become markup or a link.

const HOSTILE = "<img src=x onerror=alert(1)> [нажмите](https://evil.example/a) javascript:alert(1)";

function report(over: Partial<ConnectivityReportV1> = {}): ConnectivityReportV1 {
  return {
    schemaVersion: 1,
    suite: "network",
    trigger: "button",
    run: { episodeId: "11111111-1111-4111-8111-111111111111", phase: "closed", startedAt: "2026-12-22T20:00:00.000Z", endedAt: "2026-12-22T20:01:30.000Z" },
    app: { name: "ChatGoose Doctor", version: "1.0.2", ui: "wails", platform: "windows", os: "Windows 11", arch: "amd64" },
    clock: { status: "ok", offsetMs: 12, utcOffsetMin: 180 },
    verdicts: [{ code: "network_down", status: "fail", title: "Сеть пропала", detail: HOSTILE }],
    checks: [{
      type: "test.future", v: 7, group: "from_the_future", title: "Проверка из будущего", status: "warn", summary: HOSTILE,
      fields: [
        { key: "odd", label: "Странное поле", value: HOSTILE, kind: "hologram", tone: "bad" },
        { key: "received", label: "Получено", value: 16_384, kind: "bytes", tone: "bad" },
      ],
      error: { code: "future_error", message: HOSTILE },
    }],
    snapshots: [],
    diffs: [],
    events: [{ at: "2026-12-22T20:00:10.000Z", type: "test.event", text: HOSTILE }],
    truncated: false,
    ...over,
  };
}

const draw = (value: unknown, source?: string) => renderToStaticMarkup(createElement(ReportView, { report: value, timeZone: "Europe/Moscow", ...(source !== undefined && { source }) }));

describe("ReportView", () => {
  it("draws a check, a group and a field kind nobody has named yet", () => {
    const kept = report();
    expect(connectivityReportV1Schema.safeParse(kept).success).toBe(true);
    const html = draw(kept);
    expect(html).toContain("Проверка из будущего");
    expect(html).toContain("from_the_future");
    expect(html).toContain("Странное поле");
    expect(html).toContain("future_error");
    expect(html).toContain("16 КиБ");
    // Moscow, not the reader's own zone.
    expect(html).toContain("23:00:00");
  });

  it("shows every string as plain text: no markup, no link", () => {
    const html = draw(report());
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toMatch(/<(?:img|a|script|iframe|style)\b/i);
    expect(html).not.toMatch(/\s(?:href|src|srcdoc|style|on\w+)="/i);
  });

  it("warns about a version it does not know and shows it as it came", () => {
    const html = draw({ schemaVersion: 2, somethingNew: { deep: ["<b>да</b>"] } });
    expect(html).toContain("Незнакомая версия отчёта (2)");
    expect(html).toContain("somethingNew");
    expect(html).toContain("&lt;b&gt;да&lt;/b&gt;");
  });

  it.each([null, undefined, "текст", 7, [], {}, { schemaVersion: 1 }, {
    schemaVersion: 1, run: 5, app: [], clock: "x", verdicts: {}, checks: [null, 3, { fields: "no", status: {} }], snapshots: [null], diffs: [{ changes: 1 }], events: [{ at: "never", text: {} }],
  }])("does not fall on %j", (value) => {
    expect(draw(value)).toContain('class="report"');
  });

  it("shows the very text that was sent when it has it", () => {
    expect(draw(report(), '{"exact" :  1}')).toContain("{&quot;exact&quot; :  1}");
  });
});
