/**
 * How soon the first screen is there on a middling phone on a slow network:
 * the plan's limit is 2.5 seconds to the largest thing on it. The network and
 * the processor are slowed the way Lighthouse does it for a mobile page.
 *
 * What it leaves out is on the cautious side: this server sends its files
 * uncompressed, and Cloudflare compresses them.
 */
import { expect, test, type Browser } from "@playwright/test";
import { WITH_SERVICE } from "../playwright.config";
import { useFixtureMap } from "./map-fixture";

const LIMIT_MS = 2500;
const LOADS = 3;
const SLOW_4G = {
  offline: false,
  latency: 150,
  downloadThroughput: (1.6 * 1024 * 1024) / 8,
  uploadThroughput: (750 * 1024) / 8,
};

/** One first visit: nothing cached, nothing stored. Milliseconds to the largest thing painted. */
async function firstVisit(browser: Browser, url: string): Promise<number> {
  const context = await browser.newContext();
  try {
    await useFixtureMap(context);
    const page = await context.newPage();
    const phone = await context.newCDPSession(page);
    await phone.send("Network.enable");
    await phone.send("Network.emulateNetworkConditions", SLOW_4G);
    await phone.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await page.goto(url);
    await expect(page.getByLabel("Your name")).toBeVisible();
    // The map comes after the first screen, and must not become its largest thing.
    await expect(page.locator("canvas")).toBeVisible({ timeout: 30_000 });
    return await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          new PerformanceObserver((list) => {
            resolve(list.getEntries().at(-1)?.startTime ?? Infinity);
          }).observe({ type: "largest-contentful-paint", buffered: true });
        }),
    );
  } finally {
    await context.close();
  }
}

async function median(browser: Browser, url: string): Promise<number> {
  const times: number[] = [];
  for (let i = 0; i < LOADS; i++) times.push(await firstVisit(browser, url));
  times.sort((a, b) => a - b);
  console.info(`largest paint, ms: ${times.map(Math.round).join(", ")}`);
  return times[Math.floor(LOADS / 2)] ?? Infinity;
}

test.describe.configure({ timeout: 120_000 });

test("the first screen is there within 2.5 seconds on a slow phone", async ({
  browser,
}) => {
  expect(await median(browser, WITH_SERVICE)).toBeLessThan(LIMIT_MS);
});

test("so is the screen a shared link opens", async ({ browser, request }) => {
  const created = await request.post(`${WITH_SERVICE}/api/sessions`);
  const { code, key } = (await created.json()) as { code: string; key: string };
  const link = `${WITH_SERVICE}/m/${code}#${key}`;
  expect(await median(browser, link)).toBeLessThan(LIMIT_MS);
});
