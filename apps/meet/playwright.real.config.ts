import { defineConfig, devices } from "@playwright/test";

/**
 * The whole app on Israel's real data: the real Worker, the real fair point
 * service, which has to be running already, and a real map. It is for looking
 * at. `.github/workflows/real-map.yml` prepares what it needs:
 *
 *   FAIR_POINT_URL, FAIR_POINT_TOKEN   the running service
 *   REAL_TILES                         an .mbtiles file in the OpenMapTiles schema
 *   PICTURES                           a folder for the screenshots
 */
export const APP = "http://localhost:8792";

export default defineConfig({
  testDir: "real",
  testMatch: "*.real.ts",
  timeout: 120_000,
  expect: { timeout: 20_000 },
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  reporter: "list",
  projects: [
    {
      name: "chrome",
      use: {
        ...devices["Pixel 7"],
        deviceScaleFactor: 2,
        launchOptions: {
          args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
        },
      },
    },
    {
      // Safari's engine, the closest a runner gets to an iPhone.
      name: "safari",
      grep: /@safari/,
      use: { ...devices["iPhone 15"], deviceScaleFactor: 2 },
    },
  ],
  webServer: [
    {
      command: "node real/places-stand-in.mjs",
      url: "http://127.0.0.1:8793/healthz",
      env: { PORT: "8793" },
      stdout: "pipe",
    },
    {
      command:
        "npx wrangler dev --port 8792 --inspector-port 9332 --persist-to .wrangler/real " +
        '--var FAIR_POINT_URL:http://127.0.0.1:8793 --var "FAIR_POINT_TOKEN:$FAIR_POINT_TOKEN"',
      cwd: "../session",
      url: APP,
      timeout: 60_000,
    },
  ],
});
