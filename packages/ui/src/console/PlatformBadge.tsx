import { PLATFORM_WORDS as PLATFORM_WORD } from "@agency_hub_core/look/words";
import type { Platform } from "@agency_hub_core/shared";

export { PLATFORM_WORD };

interface PlatformBadgeProps {
  platform: Platform;
}

/** The platform of a page: plain text, one look on every screen. */
export function PlatformBadge({ platform }: PlatformBadgeProps) {
  return <span className="platform-tag">{PLATFORM_WORD[platform]}</span>;
}

