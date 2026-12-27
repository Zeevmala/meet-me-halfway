/**
 * Two people, one link, through the real client, Worker and session object.
 * Dana's phone is in Tel Aviv, Noa's in Haifa.
 */
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type WebSocketRoute,
} from "@playwright/test";
import { WITH_SERVICE, WITHOUT_SERVICE } from "../playwright.config";
import { MAP_STYLE } from "../src/map/style";
import { useFixtureMap } from "./map-fixture";

const TEL_AVIV = { latitude: 32.0853, longitude: 34.7818, accuracy: 12 };
const HAIFA = { latitude: 32.794, longitude: 34.9896, accuracy: 20 };

interface Phone {
  readonly page: Page;
  readonly context: BrowserContext;
  /** What the page wrote to its console as an error, blocked requests included. */
  readonly errors: string[];
}

async function phone(
  browser: Browser,
  geolocation: typeof TEL_AVIV,
  permitted = true,
): Promise<Phone> {
  const context = await browser.newContext({
    geolocation,
    permissions: permitted ? ["geolocation"] : [],
  });
  await useFixtureMap(context);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  return { page, context, errors };
}

async function start(page: Page, base: string, name: string): Promise<string> {
  await page.goto(base);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Start" }).click();
  await expect(
    page.getByRole("heading", { name: "Send the link to your friend" }),
  ).toBeVisible();
  return page.url();
}

async function join(page: Page, link: string, name: string): Promise<void> {
  await page.goto(link);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join" }).click();
}

async function bothIn(browser: Browser, base = WITH_SERVICE) {
  const dana = await phone(browser, TEL_AVIV);
  const noa = await phone(browser, HAIFA);
  const link = await start(dana.page, base, "Dana");
  await join(noa.page, link, "Noa");
  return { dana, noa, link };
}

const row = (page: Page, name: string) =>
  page.getByRole("listitem").filter({ hasText: name });
const pin = (page: Page, name: string) => page.getByRole("img", { name });

/** Every mark's whole box is on the map and clear of the sheet. */
async function expectAllInSight(page: Page, names: string[]): Promise<void> {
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

test("open the link, see each other, get the fair midpoint, agree on it", async ({
  browser,
}, testInfo) => {
  const { dana, noa, link } = await bothIn(browser);
  expect(link).toMatch(/\/m\/[2-9A-Z]{6}#[A-Za-z0-9_-]{22}$/);

  for (const { page } of [dana, noa]) {
    await expect(
      page.getByRole("heading", { name: "Your midpoint" }),
    ).toBeVisible();
    await expect(row(page, "Dana")).toContainText("40 min drive");
    await expect(row(page, "Noa")).toContainText("41 min drive");
  }
  await expectAllInSight(dana.page, ["Dana, you", "Noa", "Midpoint"]);
  await expectAllInSight(noa.page, ["Dana", "Noa, you", "Midpoint"]);
  await testInfo.attach("midpoint", {
    body: await dana.page.screenshot(),
    contentType: "image/png",
  });

  await dana.page.getByRole("button", { name: "Meet here" }).click();
  await expect(dana.page.getByText("Waiting for Noa to agree")).toBeVisible();
  await expect(
    noa.page.getByRole("heading", { name: "Dana suggests meeting here" }),
  ).toBeVisible();
  await noa.page.getByRole("button", { name: "Agree" }).click();

  for (const { page } of [dana, noa]) {
    await expect(
      page.getByRole("heading", { name: "You're meeting here" }),
    ).toBeVisible();
    await expect(
      page.getByRole("link", { name: "Open in Waze" }),
    ).toHaveAttribute(
      "href",
      "https://waze.com/ul?ll=32.441200,34.910100&navigate=yes",
    );
    await expect(row(page, "Dana")).not.toContainText("min");
  }
  expect([...dana.errors, ...noa.errors]).toEqual([]);
});

test("without a travel-time service the middle is labelled for what it is", async ({
  browser,
}) => {
  const { dana, noa } = await bothIn(browser, WITHOUT_SERVICE);
  for (const { page } of [dana, noa]) {
    await expect(
      page.getByRole("heading", { name: "Halfway by distance" }),
    ).toBeVisible();
    await expect(page.getByText("not by travel time")).toBeVisible();
    await expect(page.getByRole("list")).not.toContainText("min");
  }
});

test("a reload, and a lost connection, take nobody out", async ({
  browser,
}) => {
  const dana = await phone(browser, TEL_AVIV);
  const noa = await phone(browser, HAIFA);
  const sockets: WebSocketRoute[] = [];
  let reachable = true;
  await noa.context.routeWebSocket(/\/api\/sessions\//, (socket) => {
    if (!reachable) {
      void socket.close();
      return;
    }
    socket.connectToServer();
    sockets.push(socket);
  });
  const link = await start(dana.page, WITH_SERVICE, "Dana");
  await join(noa.page, link, "Noa");
  await expect(row(dana.page, "Noa")).toContainText("41 min drive");

  await dana.page.reload();
  await expect(row(dana.page, "Dana")).toContainText("(you)");
  await expect(row(dana.page, "Noa")).toContainText("41 min drive");

  reachable = false;
  for (const socket of sockets) await socket.close();
  await expect(noa.page.getByText("Reconnecting…")).toBeVisible();
  await expect(row(dana.page, "Noa")).toContainText("Last seen just now");
  await expect(pin(dana.page, "Noa")).toBeVisible();
  await expect(pin(noa.page, "Midpoint")).toBeVisible();

  reachable = true;
  await expect(noa.page.getByText("Reconnecting…")).toBeHidden({
    timeout: 15_000,
  });
  await expect(row(dana.page, "Noa")).not.toContainText("Last seen");
  await expect(dana.page.getByRole("listitem")).toHaveCount(2);
});

test("changing how you travel changes the point's minutes for both", async ({
  browser,
}) => {
  const { dana, noa } = await bothIn(browser);
  await expect(row(noa.page, "Dana")).toContainText("40 min drive");
  await dana.page.getByRole("button", { name: "Cycle" }).click();
  await expect(row(noa.page, "Dana")).toContainText("2 h ride");
  await expect(row(dana.page, "Noa")).toContainText("41 min drive");
});

test("the same name on a new browser is the same person", async ({
  browser,
}) => {
  const { dana, link } = await bothIn(browser);
  const other = await phone(browser, HAIFA);
  await other.page.goto(link);
  await expect(
    other.page.getByRole("heading", {
      name: "Dana and Noa want to meet halfway",
    }),
  ).toBeVisible();
  await other.page.getByLabel("Your name").fill("noa");
  await other.page.getByRole("button", { name: "Rejoin as Noa" }).click();
  await expect(row(other.page, "Noa")).toContainText("(you)");
  await expect(dana.page.getByRole("listitem")).toHaveCount(2);
});

test("leaving takes the person off the other phone", async ({ browser }) => {
  const { dana, noa } = await bothIn(browser);
  await expect(pin(dana.page, "Noa")).toBeVisible();
  await noa.page.getByRole("button", { name: "Leave" }).click();
  await expect(
    noa.page.getByRole("heading", { name: "You left" }),
  ).toBeVisible();
  await expect(dana.page.getByRole("listitem")).toHaveCount(1);
  await expect(pin(dana.page, "Noa")).toHaveCount(0);
});

test("a refused location says what to do", async ({ browser }) => {
  const dana = await phone(browser, TEL_AVIV, false);
  await dana.page.goto(WITH_SERVICE);
  await dana.page.getByLabel("Your name").fill("Dana");
  await dana.page.getByRole("button", { name: "Start" }).click();
  await expect(
    dana.page.getByRole("heading", { name: "Your location is off" }),
  ).toBeVisible();
  await dana.context.grantPermissions(["geolocation"]);
  await dana.page.getByRole("button", { name: "Try again" }).click();
  await expect(
    dana.page.getByRole("heading", { name: "Send the link to your friend" }),
  ).toBeVisible();
});

test("the browser accepts every font the map asks for", async ({ browser }) => {
  const { page } = await phone(browser, TEL_AVIV);
  const stacks = MAP_STYLE.layers.flatMap((layer) =>
    layer.type === "symbol" ? [layer.layout?.["text-font"] as string[]] : [],
  );
  expect(stacks.length).toBeGreaterThan(3);
  const sizes = await page.evaluate(
    (families) =>
      families.map((family) => {
        const draw = document.createElement("canvas").getContext("2d");
        if (draw === null) return 0;
        draw.font = `48px ${family.join(",")},sans-serif`;
        return Number.parseInt(draw.font, 10);
      }),
    stacks,
  );
  expect(new Set(sizes)).toEqual(new Set([48]));
});

test("links that open nothing say so", async ({ browser }) => {
  const { page } = await phone(browser, TEL_AVIV);
  await page.goto(`${WITH_SERVICE}/m/ABCDEF`);
  await expect(
    page.getByRole("heading", { name: "This link is incomplete" }),
  ).toBeVisible();
  await page.goto(`${WITH_SERVICE}/m/ABCDEF#${"A".repeat(22)}`);
  await expect(
    page.getByRole("heading", { name: "This link doesn't open a session" }),
  ).toBeVisible();
});
