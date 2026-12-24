import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { Toaster } from "sonner";
import { App } from "./App.js";
import { prefetchPages } from "./api/pages.js";
import { queryClient } from "./lib/queryClient.js";
import { useThemeStore } from "./lib/theme.js";
import { applySiteTitle } from "./lib/sites.js";
import { hubBase, isHubBeta, routerPath } from "./lib/hubEdition.js";
import "./globals.css";

applySiteTitle();

// «Статистика» can fire nothing until it has the page catalog. Starting that
// request here — before React, before the lazily-chunked route, before the first
// render — is worth ~0.5 s of the cold page. Route-scoped on purpose: a `/pages`
// request on `/login` would be a request nobody reads.
const initialPath = routerPath(window.location.pathname);
if (initialPath.startsWith("/stats") || initialPath.startsWith("/analytics")) {
  prefetchPages();
}

/** A short result, in the console's theme and look: no loud colours. */
function ConsoleToaster() {
  const theme = useThemeStore((state) => state.theme);
  return (
    <Toaster
      position="bottom-right"
      theme={theme}
      style={{ zIndex: 40 }}
      toastOptions={{
        unstyled: true,
        classNames: { toast: "toast", success: "toast-success", error: "toast-error", warning: "toast-warning" },
      }}
    />
  );
}

// A data router, for `useBlocker`: a long edit warns before it is left. The routes
// themselves stay `<Routes>` inside <App>, under this one catch-all.
const router = createBrowserRouter([
  {
    path: "*",
    element: (
      <>
        <App />
        <ConsoleToaster />
      </>
    ),
  },
], { basename: hubBase || "/" });

const root = document.getElementById("root")!;
function render() {
  createRoot(root).render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

if (isHubBeta) {
  const icon = document.createElement("link");
  icon.rel = "icon";
  icon.href = "/hub-beta.svg";
  document.head.append(icon);
  // Wait for this edition's stylesheet. Classic never fetches it.
  void import("./beta.css").then(render, () => {
    const link = document.createElement("a");
    link.href = "/";
    link.className = "btn";
    link.textContent = "Не удалось загрузить бету. Открыть обычный Hub";
    root.replaceChildren(link);
  });
} else render();
