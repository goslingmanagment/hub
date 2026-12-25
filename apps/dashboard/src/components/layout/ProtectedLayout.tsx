import { lazy, Suspense, useCallback, useState } from "react";
import { Navigate, Outlet, useLocation } from "react-router";
import { useAuthMe } from "@/api/auth";
import { usePages } from "@/api/pages";
import { KernelApiError } from "@/api/sdk";
import { ErrorBoundary } from "@/components/shared/ErrorBoundary";
import { Button, QueryNotice } from "@agency_hub_core/ui";
import { CABINET_PATH, buildLoginRoute, contentopsExit, hasHub, leavesTheConsole, opensContentopsOnly, workboardExit } from "@/lib/navigation";
import { isChatterSite } from "@/lib/sites";
import { LeaveForWorkboard } from "@/routes/ToWorkboard";
import { ConsoleFrame } from "./ConsoleFrame.js";
import { DashboardShellProvider } from "./DashboardShellContext.js";

const CommandPalette = lazy(() => import("./CommandPalette.js").then((module) => ({ default: module.CommandPalette })));

// The chatters' site serves /account, /join and /login of this app and nothing
// else, so a console route is reachable there only from inside the app — the
// catch-all, for one. Whoever arrives that way, of any role, is taken to their
// account page before the console asks the kernel for anything: the console has a
// name of its own.
export function ProtectedLayout() {
  if (isChatterSite()) return <Navigate to={CABINET_PATH} replace />;
  return <ConsoleLayout />;
}

function ConsoleLayout() {
  const location = useLocation();
  // The search: the field and ⌘K of the frame open it (packages/ui Place.tsx).
  const [paletteOpen, setPaletteOpen] = useState(false);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const { data, isLoading, isError, error, refetch, isFetching } = useAuthMe();
  const {
    data: pages,
    isLoading: isPageCatalogLoading,
    isError: isPageCatalogError,
    error: pageCatalogError,
    refetch: refetchPages,
  } = usePages({ enabled: Boolean(data?.user) && !isError });

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg">
        <div role="status" className="text-14 text-ink-3">Проверяем вход…</div>
      </div>
    );
  }

  if (error instanceof KernelApiError && error.status === 401) {
    return <Navigate to={buildLoginRoute(`${location.pathname}${location.search}${location.hash}`)} replace />;
  }
  if (isError || !data) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg p-6">
        <div role="alert" className="ui-card ui-card__body max-w-[448px]">
          <h1 className="ui-card__title">Не удалось проверить вход</h1>
          <p className="mt-2 text-14 text-ink-2">Hub не подтвердил состояние сессии. Повторите запрос, когда связь восстановится.</p>
          <Button variant="primary" className="mt-4" disabled={isFetching} onClick={() => void refetch()}>
            {isFetching ? "Проверяем…" : "Повторить"}
          </Button>
        </div>
      </div>
    );
  }

  // Hub is the owner's place (products plan §2.2): a team lead and a chatter
  // have Workboard alone. Send them to its home — another product: a page
  // load — instead of a console that is not theirs; on the console's own name,
  // to that home on the team's name, signed in on the way.
  // A content manager's login has ContentOps alone: on there, signed in through this name.
  if (opensContentopsOnly(data.user.role)) {
    return <LeaveForWorkboard href={contentopsExit()} words="Открываем ContentOps…" />;
  }
  if (!hasHub(data.user.role)) {
    const exit = workboardExit();
    return leavesTheConsole(exit) ? <LeaveForWorkboard href={exit} /> : <Navigate to={exit} replace />;
  }

  const shellValue = {
    pageCatalogState: pages ? "ready" : isPageCatalogLoading ? "loading" : "error",
    pageCatalogError: isPageCatalogError
      ? (pageCatalogError instanceof Error ? pageCatalogError : new Error("Page catalog failed to load"))
      : null,
    retryPageCatalog: refetchPages,
    pages: pages ?? [],
    findPageByLabel: (pageLabel: string | undefined) =>
      pages?.find((page) => page.label === pageLabel) ?? null,
  } as const;

  return (
    <DashboardShellProvider value={shellValue}>
      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette role={data.user.role} onClose={closePalette} />
        </Suspense>
      )}
      <ConsoleFrame user={data.user} products={data.products} searchOpen={paletteOpen} setSearchOpen={setPaletteOpen}>
        <main className="app-main">
          <div className="app-content">
            {isPageCatalogError && (
              <div className="mb-6">
                <p className="mb-1 font-medium">Каталог страниц</p>
                <QueryNotice error stale={Boolean(pages)} retry={refetchPages} />
              </div>
            )}
            <ErrorBoundary resetKey={location.pathname}>
              <Outlet />
            </ErrorBoundary>
          </div>
        </main>
      </ConsoleFrame>
    </DashboardShellProvider>
  );
}
