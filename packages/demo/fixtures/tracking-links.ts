/**
 * A Fansly page's tracking links and their days, one generator for «Продвижение»
 * (the link list) and «Статистика → Аудитория» (the links by group), so the two
 * screens tell the same story. As on the live pages: Fansly's three built-in
 * links are `linkType` 1 with `internalId` "1" For You, "2" Suggestions, "3"
 * Search, and count their visits as claims (clicks stay about zero); the
 * creator's own links are `linkType` 1000 and count clicks. Fansly sends a day
 * only when something happened; a link's money is gross only.
 */
import { between, daysAgo, hashString, isoDay, mills, pick, rng } from "../core.ts";
import type { DemoPage } from "../world.ts";

/** A stable platform-looking id of one of a page's promo objects. */
export function promoRef(page: DemoPage, kind: string, index: number): string {
  return `${7 + (hashString(`${kind}:${page.label}`) % 2)}${String(hashString(`${kind}:${page.label}:${index}`)).padStart(10, "3")}${String(index).padStart(6, "0")}`;
}

export interface DemoTrackingLink {
  linkRef: string;
  label: string;
  /** 1 Fansly's own, 1000 the creator's. */
  linkType: number;
  /** Fansly's own links say which they are; null on the creator's. */
  internalRef: string | null;
  /** Days since the link was made. */
  ageDays: number;
  weight: number;
  /** The creator's links that people also claim (a visit counted twice by Fansly's two counters). */
  claimed: boolean;
}

const LINKS: ReadonlyArray<{ label: string; linkType: number; internalRef: string | null; weight: number; claimed?: boolean }> = [
  { label: "Fansly FYP", linkType: 1, internalRef: "1", weight: 1 },
  { label: "Fansly Suggestions", linkType: 1, internalRef: "2", weight: 0.45 },
  { label: "Fansly Search", linkType: 1, internalRef: "3", weight: 0.3 },
  { label: "Reddit · r/gonewild", linkType: 1000, internalRef: null, weight: 0.8, claimed: true },
  { label: "X bio", linkType: 1000, internalRef: null, weight: 0.35 },
  { label: "Instagram story", linkType: 1000, internalRef: null, weight: 0.2 },
  { label: "TikTok link-in-bio", linkType: 1000, internalRef: null, weight: 0.25 },
  { label: "Telegram promo (Oct)", linkType: 1000, internalRef: null, weight: 0.12 },
];

export function demoTrackingLinks(page: DemoPage): DemoTrackingLink[] {
  return LINKS.map((link, index) => {
    const random = rng(`link:${page.label}:${index}`);
    return {
      linkRef: promoRef(page, "link", index),
      label: link.label,
      linkType: link.linkType,
      internalRef: link.internalRef,
      ageDays: link.linkType === 1 ? 400 : Math.round(between(random, 25, 300)),
      weight: link.weight,
      claimed: link.claimed === true,
    };
  });
}

export interface DemoTrackingDay {
  day: string;
  linkRef: string;
  clicks: number;
  claims: number;
  follows: number;
  subscriptions: number;
  grossMills: number;
}

/** The links' days with activity over the last `days` UTC days, oldest first. Each day is its own draw: any window reads the same days. */
export function demoTrackingDays(page: DemoPage, now: Date, days: number): DemoTrackingDay[] {
  const scale = Math.max(0.15, (page.followers ?? 0) / 8000);
  const out: DemoTrackingDay[] = [];
  for (const link of demoTrackingLinks(page)) {
    for (let back = Math.min(days - 1, link.ageDays); back >= 0; back -= 1) {
      const day = isoDay(daysAgo(now, back));
      const random = rng(`link-day:${page.label}:${link.linkRef}:${day}`);
      const visits = Math.round(between(random, 0, 40) * link.weight * scale);
      const follows = Math.round(between(random, 0, 14) * link.weight * scale);
      const subscriptions = random() < 0.4 ? Math.round(between(random, 0, 3) * link.weight * scale) : 0;
      const grossMills = subscriptions * mills(pick(random, [9.99, 12.99, 24.99]));
      const builtIn = link.linkType === 1;
      const clicks = builtIn ? 0 : visits;
      const claims = builtIn ? visits : link.claimed ? Math.round(visits * between(random, 0.2, 0.45)) : 0;
      if (clicks + claims + follows + subscriptions === 0) continue;
      out.push({ day, linkRef: link.linkRef, clicks, claims, follows, subscriptions, grossMills });
    }
  }
  return out.sort((left, right) => left.day.localeCompare(right.day) || left.linkRef.localeCompare(right.linkRef));
}
