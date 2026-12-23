import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router/dom";
import { Toaster } from "@agency_hub_core/ui";
import { frameDocument, previewId, routerBase, startEdition, studio } from "./app/edition.js";
import { reloadOnLostChunk } from "./app/lostChunk.js";
import { createWorkboardRouter } from "./app/routes.js";
import { queryClient } from "./shared/hub.js";
import { watchJournalPaint } from "./shared/journalPaint.js";
import { viewerComing } from "./shared/useMe.js";
import "./app.css";
import "./app/edition.css";

reloadOnLostChunk(window);
startEdition();
// Start the gate alongside the lazy route. The extension's frames and demo boards have no website session.
if (!frameDocument && !window.location.pathname.slice(routerBase.length).startsWith("/__")) void viewerComing();
const router = createWorkboardRouter();
if (studio && previewId === null) watchJournalPaint(router);
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <RouterProvider router={router} />
    <Toaster />
  </QueryClientProvider>,
);
