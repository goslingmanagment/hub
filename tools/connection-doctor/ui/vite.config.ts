import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  base: "./",
  build: {
    outDir: "../internal/ui/dist",
    emptyOutDir: true, // public/.keep comes back with every build
    target: ["es2022", "safari16.4", "edge109"],
    assetsInlineLimit: 0,
    modulePreload: false,
  },
});
