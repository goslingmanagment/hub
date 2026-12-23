import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router/dom";
import { Toaster } from "@agency_hub_core/ui";
import { frameDocument, markDocument, previewId, routerBase } from "./app/document.js";
import { reloadOnLostChunk } from "./app/lostChunk.js";
import { markMenuFolded, menuFolded } from "./app/menuFold.js";
import { createWorkboardRouter } from "./app/routes.js";
import { queryClient } from "./shared/hub.js";
import { watchJournalPaint } from "./shared/journalPaint.js";
import { startRows } from "./shared/rows/start.js";
import { viewerComing } from "./shared/useMe.js";
import "./app.css";
import "./app/site.css";

reloadOnLostChunk(window);
markDocument();
// Before the menu itself is drawn: its place is as wide from the first frame. A preview's menu does not fold.
if (!frameDocument && previewId === null) markMenuFolded(menuFolded());
// The rows the page came with, before anything is drawn: the first drawing has the numbers.
startRows();
// Start the gate alongside the lazy route. The extension's frames and demo boards have no website session.
if (!frameDocument && !window.location.pathname.slice(routerBase.length).startsWith("/__")) void viewerComing();
const router = createWorkboardRouter();
if (!frameDocument && previewId === null) watchJournalPaint(router);
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <RouterProvider router={router} />
    <Toaster />
  </QueryClientProvider>,
);
