import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router/dom";
import { Toaster } from "@agency_hub_core/ui";
import { startEdition } from "./app/edition.js";
import { reloadOnLostChunk } from "./app/lostChunk.js";
import { createWorkboardRouter } from "./app/routes.js";
import { queryClient } from "./shared/hub.js";
import "./app.css";
import "./app/edition.css";

reloadOnLostChunk(window);
startEdition();
const router = createWorkboardRouter();
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <RouterProvider router={router} />
    <Toaster />
  </QueryClientProvider>,
);
