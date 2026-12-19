import { listActiveSaleDecisions, listHandinSalesOnPages, listSaleFacts, listVisiblePages, type Database } from "@agency_hub_core/db";
import { saleGaps, sendCoverage } from "./send-coverage.ts";

function sentIds(log: string, account: string | undefined) {
  const ids = new Map<string, Set<string>>();
  for (const line of log.split(/\r?\n/)) {
    if (!/^\s*\+[\d:.]+ send sent\s/.test(line)) continue;
    const { accountId, chatId, localId, messageId } = Object.fromEntries([...line.matchAll(/\b(\w+)=([^\s]+)/g)].map((m) => [m[1], m[2]]));
    if (!account || accountId !== account || !chatId || !localId || !messageId) continue;
    const key = `${chatId}:${messageId}`;
    const entries = ids.get(key) ?? new Set<string>();
    entries.add(localId);
    ids.set(key, entries);
  }
  return ids;
}

export async function sendGapReport(db: Database, label: string, from: Date, to: Date, log: string, account?: string) {
  const page = (await listVisiblePages(db)).find((p) => p.label === label);
  if (!page) throw new Error("Unknown page");
  const exports = sentIds(log, account);
  const rows = await listHandinSalesOnPages(db, { from, to, pageIds: [page.id], limit: 10001 });
  if (rows.length > 10000) throw new Error("More than 10000 sales, shorten the window");
  const gaps = await saleGaps(db, rows.map((s) => ({ pageId: page.id, ref: String(s.transactionId), occurredAt: s.occurredAt.getTime() })), new Set());
  const transactionIds = [...gaps.keys()];
  const decisions = await listActiveSaleDecisions(db, transactionIds);
  const facts = new Map((await listSaleFacts(db, { transactionIds })).map((f) => [f.transactionId, f]));
  const sales = rows.flatMap((row) => {
    const gap = gaps.get(row.transactionId);
    if (!gap) return [];
    const fan = row.fan.fanRef;
    const direct = gap.missing.filter((m) => fan !== null && m.fan === fan && m.at < row.occurredAt.getTime());
    const bought = facts.get(row.transactionId);
    const sentAt = bought?.ppvSentAt?.getTime();
    const inMinute = (at?: number) => at !== undefined && gap.active.some((m) => m.at === Math.floor(at / 60_000) * 60_000);
    const last = direct.at(-1);
    const evidence = [...new Set([...direct.map((msg) => msg.id), bought?.ppvMessageRef])].flatMap((messageId) => {
      const found = exports.get(`${fan}:${messageId}`);
      return found?.size === 1 ? [{ messageId, localId: [...found][0] }] : [];
    });
    return [{
      sale: row.transactionId, at: row.occurredAt, kind: row.kind, netMills: row.netMills, home: row.home,
      decision: decisions.get(row.transactionId)?.id ?? null,
      suggested: gap.suggestion?.code ?? null, active: [...new Set(gap.active.map((m) => m.code ?? m.name))],
      ambiguity: gap.suggestion?.code ? null : gap.active.length ? "несколько человек или вход без привязки" : "нет ввода",
      missingToFan: direct.length, last: last ? new Date(last.at) : null, lastInInputMinute: inMinute(last?.at),
      ppv: bought?.ppvMessageRef ? { id: bought.ppvMessageRef, sentAt: bought.ppvSentAt, inInputMinute: inMinute(sentAt) } : null,
      evidence,
    }];
  });
  const coverage = await sendCoverage(db, [{ id: page.id, pageLabel: label }], (to.getTime() - from.getTime()) / 60_000, to);
  return { ...coverage, sales };
}
