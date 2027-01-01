import { Navigate, useParams, useSearchParams } from "react-router";
import { customOrderBuilder } from "@agency_hub_core/shared";
import { ErrorState, Skeleton } from "@agency_hub_core/ui";
import { useCustomBoard } from "@/shared/customBoard";
import { useBuilt } from "@/shared/rows/useBuilt";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { CustomsFactsScreen } from "./facts";

export function CustomsEntry() {
  const board = useCustomBoard();
  const [params] = useSearchParams();
  const code = params.get("order");
  // A direct link names the panel already. Let its keys travel with the lists.
  useBuilt(customOrderBuilder, code && board.isPending ? { code } : null);
  if (board.data) return <CustomsFactsScreen />;
  return (
    <>
      <ScreenHeader title="Кастомы" />
      <div className="wb-content">
        {board.isError
          ? <ErrorState onRetry={() => void board.refetch()} retrying={board.isFetching}>Заказы не загрузились: Hub не ответил.</ErrorState>
          : <Skeleton height={480} />}
      </div>
    </>
  );
}

/** `/customs/K-123`: «Кастомы» with that order's panel open. */
export function CustomOrderEntry() {
  const { code = "" } = useParams();
  return <Navigate to={{ pathname: "/customs", search: `?order=${encodeURIComponent(code)}` }} replace />;
}
