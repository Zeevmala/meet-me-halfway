import { defineConfig, devices } from "@playwright/test";

/**
 * Two copies of the real Worker run locally: one that has a fair point
 * service, and one that has none and shows the stand-in.
 */
export const WITH_SERVICE = "http://localhost:8790";
export const WITHOUT_SERVICE = "http://localhost:8791";
const FAIR_POINT_PORT = 8799;

const worker = (port: number, inspector: number, extra = "") =>
  `npx wrangler dev --port ${port} --inspector-port ${inspector} --persist-to .wrangler/e2e-${port} ${extra}`;

// Compatibility: a browser of your own for machines that can't download Playwright's.
const executablePath = process.env.HALFWAY_CHROMIUM;

export default defineConfig({
  testDir: "e2e",
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  workers: 2,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    ...devices["Pixel 7"],
    trace: "retain-on-failure",
    launchOptions: {
      args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
      ...(executablePath === undefined
        ? {}
        : { executablePath, chromiumSandbox: false }),
    },
  },
  projects: [
    { name: "phones", testIgnore: "speed.spec.ts" },
    {
      // Afterwards and one at a time: a busy runner is not a slow phone.
      name: "speed",
      testMatch: "speed.spec.ts",
      dependencies: ["phones"],
      fullyParallel: false,
      use: { trace: "off" },
    },
  ],
  webServer: [
    {
      command: "node e2e/fair-point-server.mjs",
      url: `http://127.0.0.1:${FAIR_POINT_PORT}/healthz`,
      env: { PORT: String(FAIR_POINT_PORT) },
    },
    {
      command: worker(
        8790,
        9330,
        `--var FAIR_POINT_URL:http://127.0.0.1:${FAIR_POINT_PORT} --var FAIR_POINT_TOKEN:e2e`,
      ),
      cwd: "../session",
      url: WITH_SERVICE,
      timeout: 60_000,
    },
    {
      command: worker(8791, 9331),
      cwd: "../session",
      url: WITHOUT_SERVICE,
      timeout: 60_000,
    },
  ],
});
