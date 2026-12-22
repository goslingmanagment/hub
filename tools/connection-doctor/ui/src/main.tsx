import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./report/report.css";
import "./app.css";
import { App } from "./App.js";
import { wails } from "./bridge.js";

// `pnpm dev` shows the page in a browser with invented data; the build has none of it.
const bridge = import.meta.env.DEV ? (await import("./dev.js")).pretend : wails;

// A file dropped on a web view replaces the page.
for (const type of ["dragover", "drop"]) window.addEventListener(type, (event) => event.preventDefault());

createRoot(document.getElementById("root")!).render(<StrictMode><App bridge={bridge} /></StrictMode>);
