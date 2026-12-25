import { Navigate, useParams } from "react-router";
import { ErrorState, Skeleton } from "@agency_hub_core/ui";
import { useCustomBoard } from "@/shared/customBoard";
import { ScreenHeader } from "@/shared/ScreenHeader";
import { CustomsFactsScreen } from "./facts";

export function CustomsEntry() {
  const board = useCustomBoard();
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
