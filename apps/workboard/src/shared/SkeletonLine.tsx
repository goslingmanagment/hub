import { Skeleton } from "@agency_hub_core/ui";

/** One line of text that is not here yet: as tall as the line will be, the grey a little lower than the letters. */
export function SkeletonLine({ width, height = 12 }: { width: number | string; height?: number }) {
  return (
    <span aria-hidden style={{ display: "flex", alignItems: "center", height: "1lh", maxWidth: "100%" }}>
      <Skeleton width={width} height={height} radius={height > 16 ? 6 : 4} />
    </span>
  );
}
