import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { Toaster } from "sonner";
import { App } from "./App.js";
import { prefetchPages } from "./api/pages.js";
import { queryClient } from "./lib/queryClient.js";
import { withoutBeta } from "./lib/redirects.js";
import { useThemeStore } from "@agency_hub_core/ui/theme";
import { applySiteTitle } from "./lib/sites.js";
import "./globals.css";

applySiteTitle();

// An old bookmark of the beta: put right before the router or a request reads the address.
const { pathname, search, hash } = window.location;
const address = withoutBeta(pathname);
if (address !== pathname) window.history.replaceState(window.history.state, "", address + search + hash);

// «Статистика» can fire nothing until it has the page catalog. Starting that
// request here — before React, before the lazily-chunked route, before the first
// render — is worth ~0.5 s of the cold page. Route-scoped on purpose: a `/pages`
// request on `/login` would be a request nobody reads.
if (address.startsWith("/stats") || address.startsWith("/analytics")) {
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
]);

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
);
