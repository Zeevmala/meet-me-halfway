import { defineConfig } from "vitest/config";

export default defineConfig({
  build: { target: "es2022", sourcemap: true },
  // Compatibility: MapLibre 6 ships its worker as a module that imports a shared chunk.
  worker: { format: "es" },
  server: { proxy: { "/api": { target: "http://127.0.0.1:8787", ws: true } } },
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
