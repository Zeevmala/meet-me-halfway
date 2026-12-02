/// <reference types="vitest/config" />
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { swCacheBust } from "./sw-cache-bust";
import { readFileSync } from "fs";
import { resolve } from "path";

interface FirebaseHostingConfig {
  hosting: {
    headers: { source: string; headers: { key: string; value: string }[] }[];
  };
}

/**
 * The headers Firebase Hosting sends on every response, for `vite preview`.
 *
 * Read from firebase.json rather than copied, so the e2e suite runs under the
 * policy production actually serves. It did not before: preview sent no CSP,
 * so the production CSP blocking Mapbox's stylesheet — which pushed every map
 * marker below the canvas — was invisible to every test.
 *
 * Only the `**` rule applies; the per-glob cache rules have nothing to say
 * about what a test can observe. The e2e build's RTDB emulator is the one
 * addition: it is a loopback origin production never talks to, so it joins
 * `connect-src` in that mode alone and the rest of the policy stays verbatim.
 */
function productionHeaders(rtdbEmulatorHost: string | undefined) {
  const firebase = JSON.parse(
    readFileSync(resolve(__dirname, "../../firebase.json"), "utf-8"),
  ) as FirebaseHostingConfig;
  const global = firebase.hosting.headers.find((rule) => rule.source === "**");
  if (!global) throw new Error('firebase.json has no "**" header rule');

  const headers = Object.fromEntries(
    global.headers.map(({ key, value }) => [key, value]),
  );
  if (rtdbEmulatorHost) {
    headers["Content-Security-Policy"] = headers[
      "Content-Security-Policy"
    ].replace(
      "connect-src",
      `connect-src http://${rtdbEmulatorHost} ws://${rtdbEmulatorHost}`,
    );
  }
  return headers;
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), swCacheBust()],
  server: {
    hmr: true,
  },
  preview: {
    headers: productionHeaders(
      loadEnv(mode, __dirname, "VITE_").VITE_RTDB_EMULATOR_HOST,
    ),
  },
  optimizeDeps: {
    include: [
      "mapbox-gl",
      "firebase/app",
      "firebase/auth",
      "firebase/database",
    ],
  },
  build: {
    sourcemap: !!process.env.CI,
    rollupOptions: {
      output: {
        manualChunks: {
          // `react-dom/client` by name: it is the entry `main.tsx` imports,
          // and a different module from `react-dom`. Listing only the latter
          // left the renderer — all but 4 kB of React — in the entry chunk,
          // re-downloaded with every release instead of cached across them.
          react: ["react", "react-dom", "react-dom/client"],
          firebase: ["firebase/app", "firebase/auth", "firebase/database"],
          mapbox: ["mapbox-gl"],
          i18n: ["i18next", "react-i18next"],
          sentry: ["@sentry/react"],
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    include: ["src/**/*.test.{ts,tsx}"],
  },
}));
