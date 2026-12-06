// Builds the dashboard into dashboard/dist, which scripts/cluster.ts serves
// with the live data on http://127.0.0.1:4300.
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: { outDir: "dist", emptyOutDir: true },
});
