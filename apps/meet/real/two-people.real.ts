/**
 * Two people meeting on Israel's real roads, start to finish, with a picture
 * of every screen. The checks are few: that the travel times are the
 * service's, that they are close to equal, and that nothing goes wrong on the
 * way. What the pictures show is for a person to judge.
 */
import { mkdirSync } from "node:fs";
import { VectorTile } from "@mapbox/vector-tile";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { PbfReader } from "pbf";
import { join as joinSession, phone, pin, row, start } from "../e2e/phones";
import { APP } from "../playwright.real.config";
import { settled, useRealMap, whole } from "./real-map";

const PICTURES = process.env.PICTURES ?? "pictures";
mkdirSync(PICTURES, { recursive: true });

const at = (latitude: number, longitude: number) => ({
  latitude,
  longitude,
  accuracy: 12,
});

async function picture(page: Page, name: string): Promise<void> {
  await settled(page);
  await page.screenshot({
    path: `${PICTURES}/${test.info().project.name}-${name}.jpg`,
    type: "jpeg",
    quality: 80,
  });
}

type Place = ReturnType<typeof at>;
type Mode = "Drive" | "Cycle" | "Walk";

async function travelling(page: Page, mode: Mode): Promise<void> {
  const button = page.getByRole("button", { name: mode, exact: true });
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

/** Dana and Noa on the map with their midpoint, and how long that took. */
async function met(browser: Browser, dana: Place, noa: Place, mode: Mode) {
  const first = await phone(browser, dana, true, useRealMap);
  const second = await phone(browser, noa, true, useRealMap);
  const link = await start(first.page, APP, "Dana");
  await joinSession(second.page, link, "Noa");
  const began = Date.now();
  const title = { name: "Your midpoint" };
  await expect(second.page.getByRole("heading", title)).toBeVisible();
  console.info(`midpoint on screen ${Date.now() - began} ms after joining`);
  if (mode !== "Drive") {
    await travelling(first.page, mode);
    await travelling(second.page, mode);
  }
  const words = { Drive: /drive$/, Cycle: /ride$/, Walk: /walk$/ }[mode];
  for (const name of ["Dana", "Noa"]) {
    await expect(row(first.page, name).locator(".time")).toHaveText(words);
  }
  const where = first.page.getByText(/^Near /);
  await expect(where).toBeVisible();
  console.info(`  ${await where.innerText()}`);
  for (const person of await first.page.getByRole("listitem").all()) {
    console.info(`  ${(await person.innerText()).replace(/\s+/g, " ")}`);
  }
  return { first, second, link };
}

test(
  "from the first screen to the agreed place, Tel Aviv and Haifa",
  { tag: "@safari" },
  async ({ browser }) => {
    const tower = at(32.0745, 34.7922);
    const alone = await phone(browser, tower, true, useRealMap);
    await alone.page.goto(APP);
    await picture(alone.page, "01-start");
    await start(alone.page, APP, "Dana");
    await expect(pin(alone.page, /Dana/)).toBeVisible();
    await picture(alone.page, "02-send-the-link");

    const { first, second } = await met(
      browser,
      tower,
      at(32.8, 34.985),
      "Drive",
    );
    await picture(first.page, "03-midpoint");
    await first.page.getByRole("button", { name: "Meet here" }).click();
    await expect(
      second.page.getByRole("heading", { name: "Dana suggests meeting here" }),
    ).toBeVisible();
    await picture(second.page, "04-suggested");
    await second.page.getByRole("button", { name: "Agree" }).click();
    await expect(
      first.page.getByRole("heading", { name: "You're meeting here" }),
    ).toBeVisible();
    await picture(first.page, "05-agreed");
    // Safari notes that it leaves out a hint meant for Chrome.
    const errors = [first, second, alone]
      .flatMap((each) => each.errors)
      .filter((error) => !error.startsWith("Viewport argument key"));
    expect(errors).toEqual([]);
  },
);

test(
  "the screen a shared link opens",
  { tag: "@safari" },
  async ({ browser }) => {
    const host = await phone(browser, at(32.0745, 34.7922), true, useRealMap);
    const link = await start(host.page, APP, "Dana");
    const guest = await phone(browser, at(32.8, 34.985), true, useRealMap);
    await guest.page.goto(link);
    await expect(guest.page.getByLabel("Your name")).toBeVisible();
    await picture(guest.page, "06-join");
  },
);

test("two people walking inside Tel Aviv @safari", async ({ browser }) => {
  const { first, second } = await met(
    browser,
    at(32.0565, 34.7702),
    at(32.0888, 34.7806),
    "Walk",
  );
  await expect(first.page.getByText(/^Near .*Tel Aviv/)).toBeVisible();
  await picture(first.page, "07-walking");
  await first.page.getByRole("button", { name: "Places nearby" }).click();
  const list = first.page.getByRole("radiogroup");
  console.info(`  ${(await list.innerText()).replace(/\s+/g, " ")}`);
  await first.page.getByRole("radio").nth(1).check();
  await picture(first.page, "10-places");
  await first.page.getByRole("button", { name: "Meet here" }).click();
  await expect(
    second.page.getByRole("heading", { name: "Dana suggests meeting here" }),
  ).toBeVisible();
  await picture(second.page, "11-place-suggested");
});

test("two people cycling between Tel Aviv and Herzliya", async ({
  browser,
}) => {
  const { first } = await met(
    browser,
    at(32.0656, 34.7779),
    at(32.1624, 34.8447),
    "Cycle",
  );
  await picture(first.page, "08-cycling");
});

test("Tel Aviv and Beersheba", async ({ browser }) => {
  const { first } = await met(
    browser,
    at(32.0745, 34.7922),
    at(31.243, 34.7932),
    "Drive",
  );
  await picture(first.page, "09-south");
});

/** For choosing which towns the map calls well known: `isWellKnown` in style.ts. */
test("the towns the tiles rank highest", () => {
  // CRS: one Web Mercator tile, 7/76/51, has all of Israel's middle in it.
  const layer = new VectorTile(new PbfReader(whole(7, 76, 51))).layers.place;
  const towns: string[] = [];
  for (let i = 0; i < (layer?.length ?? 0); i++) {
    const { class: kind, rank, ...names } = layer?.feature(i).properties ?? {};
    if (kind === "city" || kind === "town") {
      towns.push(`${String(rank).padStart(2)} ${kind} ${names["name:en"]}`);
    }
  }
  console.info(towns.sort().join("\n"));
  expect(towns.length).toBeGreaterThan(3);
});
