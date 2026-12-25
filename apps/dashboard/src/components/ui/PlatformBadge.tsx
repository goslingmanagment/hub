import { PLATFORM_WORDS } from "@agency_hub_core/look/words";
import type { Platform } from "@agency_hub_core/shared";

/** The platform of a page: plain text, one look on every screen. */
export function PlatformBadge({ platform }: { platform: Platform }) {
  return <span className="platform-tag">{PLATFORM_WORDS[platform]}</span>;
}
