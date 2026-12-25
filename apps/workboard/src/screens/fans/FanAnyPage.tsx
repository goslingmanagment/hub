import { Navigate, useLocation, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { EmptyState, ErrorState, LinkButton, Skeleton } from "@agency_hub_core/ui";
import { buildFanProfileNavigation } from "@agency_hub_core/ui/fanLinks";
import { KernelApiError } from "@agency_hub_core/ui/hubClient";
import { kernel } from "@/shared/hub";

const FAN_PLATFORMS: ReadonlySet<string> = new Set(["fansly", "onlyfans", "telegram"]);

/**
 * A fan with no page in the address: opens the page where they spent the most. Hub answers the fan's pages by the
 * viewer's teams, so it is always one the viewer sees. The address's `?period=` and the state go on.
 */
export function FanAnyPageScreen() {
  const { platform = "", platformUserId = "" } = useParams<{ platform: string; platformUserId: string }>();
  const location = useLocation();
  const known = FAN_PLATFORMS.has(platform);
  const detail = useQuery({
    queryKey: ["crossPageFanDetail", platform, platformUserId],
    queryFn: ({ signal }) => kernel.crossPageFanDetail({ params: { platform, platformUserId } as Parameters<typeof kernel.crossPageFanDetail>[0]["params"] }, { signal }),
    meta: { suppressGlobalError: true },
    retry: false,
    enabled: known,
  });
  if (!known) return <EmptyState title="Такой страницы нет" action={<LinkButton to="/" size="sm">На главную</LinkButton>} />;
  if (detail.isLoading) return <Skeleton width={320} />;
  const missing = detail.error instanceof KernelApiError && detail.error.status === 404;
  if (detail.isError && !missing) return <ErrorState onRetry={detail.refetch} />;
  // The most money first; a tie keeps the answer's order.
  const top = (detail.data?.pages ?? []).reduce<{ pageLabel: string; totalCreatorNetMills: number } | null>(
    (best, page) => (best === null || page.totalCreatorNetMills > best.totalCreatorNetMills ? page : best),
    null,
  );
  if (!top) {
    return (
      <EmptyState title="Такого фана нет на ваших страницах" action={<LinkButton to="/fans" size="sm">К фанам</LinkButton>}>
        Он мог удалить аккаунт. Операции такого фана остаются в истории.
      </EmptyState>
    );
  }
  return <Navigate to={`${buildFanProfileNavigation(top.pageLabel, platform, platformUserId, "/fans").to}${location.search}`} state={location.state ?? { backTo: "/fans" }} replace />;
}
