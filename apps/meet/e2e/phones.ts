/** Two phones for the end-to-end tests, and what is looked for on them. */
import {
  expect,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { WITH_SERVICE } from "../playwright.config";
import { useFixtureMap } from "./map-fixture";

interface Place {
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracy: number;
}

export const TEL_AVIV = { latitude: 32.0853, longitude: 34.7818, accuracy: 12 };
export const HAIFA = { latitude: 32.794, longitude: 34.9896, accuracy: 20 };

export interface Phone {
  readonly page: Page;
  readonly context: BrowserContext;
  /** What the page wrote to its console as an error, blocked requests included. */
  readonly errors: string[];
  /** Everything the session sent this page. */
  readonly heard: string[];
  /** Every address the page asked for or connected to, without the part a browser keeps to itself. */
  readonly addresses: string[];
}

export async function phone(
  browser: Browser,
  geolocation: Place,
  permitted = true,
  useMap = useFixtureMap,
): Promise<Phone> {
  const context = await browser.newContext({
    geolocation,
    permissions: permitted ? ["geolocation"] : [],
  });
  await useMap(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const heard: string[] = [];
  const addresses: string[] = [];
  const asked = (url: string) => addresses.push(url.replace(/#.*$/, ""));
  page.on("request", (request) => asked(request.url()));
  page.on("websocket", (socket) => {
    asked(socket.url());
    socket.on("framereceived", ({ payload }) => heard.push(String(payload)));
  });
  return { page, context, errors, heard, addresses };
}

export async function start(
  page: Page,
  base: string,
  name: string,
): Promise<string> {
  await page.goto(base);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Start" }).click();
  await expect(
    page.getByRole("heading", { name: "Send the link to your friend" }),
  ).toBeVisible();
  return page.url();
}

export async function join(
  page: Page,
  link: string,
  name: string,
): Promise<void> {
  await page.goto(link);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join" }).click();
}

export async function bothIn(
  browser: Browser,
  {
    base = WITH_SERVICE,
    onNoa,
  }: {
    readonly base?: string;
    /** Prepares Noa's browser before its first page. */
    readonly onNoa?: (context: BrowserContext) => Promise<void>;
  } = {},
) {
  const dana = await phone(browser, TEL_AVIV);
  const noa = await phone(browser, HAIFA);
  await onNoa?.(noa.context);
  const link = await start(dana.page, base, "Dana");
  await join(noa.page, link, "Noa");
  return { dana, noa, link };
}

export const row = (page: Page, name: string) =>
  page.getByRole("listitem").filter({ hasText: name });
export const pin = (page: Page, name: string | RegExp) =>
  page.getByRole("img", { name });

/** Every mark's whole box is on the map and clear of the sheet. */
export async function expectAllInSight(
  page: Page,
  names: string[],
): Promise<void> {
  await expect(async () => {
    const sheet = await page.getByRole("main").boundingBox();
    const size = page.viewportSize();
    if (sheet === null || size === null) throw new Error("nothing on screen");
    for (const name of names) {
      const box = await pin(page, name).boundingBox();
      if (box === null) throw new Error(`${name} is not on the map`);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(size.width);
      const wide = sheet.width < size.width * 0.6;
      if (wide) expect(box.x).toBeGreaterThanOrEqual(sheet.x + sheet.width);
      else expect(box.y + box.height).toBeLessThanOrEqual(sheet.y);
    }
  }).toPass({ timeout: 10_000 });
}
