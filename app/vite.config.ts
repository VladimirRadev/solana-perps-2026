import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// base "./" so the build works from any static path (GitHub Pages project site, IPFS, a folder).
export default defineConfig({
  base: "./",
  plugins: [react()],
  define: { "process.env": {} },
  build: { target: "es2022", chunkSizeWarningLimit: 2000 },
});
