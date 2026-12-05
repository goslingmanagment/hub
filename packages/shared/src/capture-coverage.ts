/** Stable names written to `capture_coverage.plane`. */
export const CAPTURE_COVERAGE_PLANES = Object.freeze({
  statsAccountDaily: "stats_account_daily",
  statsAccountHourly: "stats_account_hourly",
  statsEarnings: "stats_earnings",
  notifications: "notifications",
  postLikes: "post_likes",
  /** The page's timeline: every post published up to the head instant is captured (ContentOps entry E7). */
  posts: "posts",
  catalog: "catalog",
  catalogVaultMedia: "catalog_vault_media",
  catalogMediaHydration: "catalog_media_hydration",
  postReplies: "post_replies",
  payouts: "payouts",
  mediaStats: "media_stats",
  /** Fansly creator statistics of 2026-10, account plane (`creator-stats.*`). */
  creatorStatsAccount: "creator_stats_account",
  /** Fansly creator statistics of 2026-10, audience plane (`creator-stats.audience*`, `.media-shown`). */
  creatorStatsAudience: "creator_stats_audience",
  /** Fansly creator statistics of 2026-10, media plane (`creator-stats.media*`). */
  creatorStatsMedia: "creator_stats_media",
  /** Chargebacks and refunds (0454): scope `ofapi_chargebacks` (a complete OFAPI walk), `chatspace_ledger_deep` (the
   * ChatSpace ledger's deep pass), `fansly_stats_refunds` (Fansly's refunds statistics). */
  refunds: "refunds",
} as const);

export type CaptureCoveragePlane =
  typeof CAPTURE_COVERAGE_PLANES[keyof typeof CAPTURE_COVERAGE_PLANES];

/** Maximum acceptable lag behind the selected window's head. */
export const CAPTURE_COVERAGE_HEAD_TOLERANCE_MS: Readonly<
  Partial<Record<CaptureCoveragePlane, number>>
> = Object.freeze({
  [CAPTURE_COVERAGE_PLANES.statsAccountHourly]: 12 * 60 * 60 * 1_000,
  [CAPTURE_COVERAGE_PLANES.statsAccountDaily]: 48 * 60 * 60 * 1_000,
  [CAPTURE_COVERAGE_PLANES.statsEarnings]: 48 * 60 * 60 * 1_000,
  [CAPTURE_COVERAGE_PLANES.notifications]: 48 * 60 * 60 * 1_000,
  // The `posts.refresh` SLO: three of its 6-hour rounds.
  [CAPTURE_COVERAGE_PLANES.posts]: 18 * 60 * 60 * 1_000,
  [CAPTURE_COVERAGE_PLANES.catalog]: 8 * 24 * 60 * 60 * 1_000,
  [CAPTURE_COVERAGE_PLANES.catalogVaultMedia]: 8 * 24 * 60 * 60 * 1_000,
  [CAPTURE_COVERAGE_PLANES.catalogMediaHydration]: 8 * 24 * 60 * 60 * 1_000,
  [CAPTURE_COVERAGE_PLANES.postReplies]: 8 * 24 * 60 * 60 * 1_000,
  [CAPTURE_COVERAGE_PLANES.payouts]: 8 * 24 * 60 * 60 * 1_000,
  [CAPTURE_COVERAGE_PLANES.mediaStats]: 8 * 24 * 60 * 60 * 1_000,
  [CAPTURE_COVERAGE_PLANES.creatorStatsAccount]: 6 * 60 * 60 * 1_000,
  [CAPTURE_COVERAGE_PLANES.creatorStatsAudience]: 48 * 60 * 60 * 1_000,
  [CAPTURE_COVERAGE_PLANES.creatorStatsMedia]: 6 * 60 * 60 * 1_000,
});
