import { defineConfig } from "vite";

export default defineConfig({
  root: "ui",
  base: "./",
  envDir: false,
  build: {
    outDir: "../dist",
    emptyOutDir: true,
  },
});
