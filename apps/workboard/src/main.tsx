import { QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router/dom";
import { Toaster } from "@agency_hub_core/ui";
import { frameDocument, markDocument, previewId, routerBase } from "./app/document.js";
import { reloadOnLostChunk } from "./app/lostChunk.js";
import { markMenuFolded, menuFolded } from "./app/menuFold.js";
import { createWorkboardRouter } from "./app/routes.js";
import { watchSpeed } from "./app/speed.js";
import { queryClient } from "./shared/hub.js";
import { startRows } from "./shared/rows/start.js";
import { viewerComing } from "./shared/useMe.js";
import "./app.css";
import "./app/site.css";

reloadOnLostChunk(window);
markDocument();
// Before the menu itself is drawn: its place is as wide from the first frame. A preview's menu does not fold.
if (!frameDocument && previewId === null) markMenuFolded(menuFolded());
// The rows the page came with, before anything is drawn: the first drawing has the numbers.
const page = startRows();
const root = document.getElementById("root")!;
// Every screen of ChatGoose in one document: it has a channel in place of a router, and draws nothing until it is told.
if (window.location.pathname === `${routerBase}/frame/host`) void import("./host/HostFrame.js").then(({ startHost }) => startHost(root));
else {
  // Start the gate alongside the lazy route. The extension's frames and demo boards have no website session.
  const site = !frameDocument && !window.location.pathname.slice(routerBase.length).startsWith("/__");
  if (site) void viewerComing();
  const router = createWorkboardRouter(page);
  if (site && previewId === null) watchSpeed(router, page?.build ?? null);
  const draw = () => createRoot(root).render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
      <Toaster />
    </QueryClientProvider>,
  );
  // With the rows here the code of the screen, preloaded, is a moment away: the first drawing is the screen, not its
  // placeholder. Code that takes longer finds the frame drawn.
  if (page === null) draw();
  else void Promise.race([opened(router), new Promise((late) => setTimeout(late, 200))]).then(draw);
}

function opened(router: ReturnType<typeof createWorkboardRouter>): Promise<void> {
  return new Promise((done) => {
    const look = ({ initialized }: typeof router.state) => {
      if (!initialized) return;
      stop();
      done();
    };
    const stop = router.subscribe(look);
    look(router.state);
  });
}
