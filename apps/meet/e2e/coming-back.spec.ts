/**
 * The plan's reconnect scenarios on two phones: nobody is lost by driving
 * there with Waze open, by a network that goes without saying so, or by
 * opening the link in another browser. What a dropped connection and a reload
 * do is in two-people.spec.ts, and every order of lost messages is in
 * test/link.test.ts and the session's own tests.
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { bothIn, HAIFA, phone, pin, row } from "./phones";

const HADERA = { latitude: 32.44, longitude: 34.92, accuracy: 8 };

/**
 * Compatibility: a browser under test never hides its page, so this says what
 * a phone says when another app comes to the front and when it goes again.
 */
async function setVisible(page: Page, visible: boolean): Promise<void> {
  await page.evaluate(
    (state) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
      });
      document.dispatchEvent(new Event("visibilitychange"));
    },
    visible ? "visible" : "hidden",
  );
}

/** A network that can go silent: nothing passes on the sockets open then, and neither end is told. */
async function fadingNetwork(context: BrowserContext) {
  const open = new Set<{ silent: boolean }>();
  await context.routeWebSocket(/\/api\/sessions\//, (socket) => {
    const state = { silent: false };
    open.add(state);
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (!state.silent) server.send(message);
    });
    server.onMessage((message) => {
      if (!state.silent) socket.send(message);
    });
  });
  return {
    fade: () => {
      for (const state of open) state.silent = true;
    },
  };
}

async function expectBoth(page: Page): Promise<void> {
  await expect(page.getByRole("listitem")).toHaveCount(2);
  await expect(pin(page, /^Dana/)).toBeVisible();
  await expect(pin(page, /^Noa/)).toBeVisible();
}

test("driving there with Waze in front loses nobody, and the place holds", async ({
  browser,
}) => {
  let network = { fade: (): void => undefined };
  const { dana, noa } = await bothIn(browser, {
    onNoa: async (context) => {
      network = await fadingNetwork(context);
    },
  });
  await dana.page.getByRole("button", { name: "Meet here" }).click();
  await noa.page.getByRole("button", { name: "Agree" }).click();
  await expect(
    noa.page.getByRole("link", { name: "Open in Waze" }),
  ).toBeVisible();

  // Waze comes to the front, and the phone's network changes on the way.
  await setVisible(noa.page, false);
  network.fade();

  // Three minutes later on Dana's phone. Only its clock moves: nothing came.
  // Compatibility: Playwright's own clock also takes over the page's animation
  // frames, and the map then never comes to rest.
  await dana.page.evaluate((ms) => {
    const now = Date.now.bind(Date);
    Date.now = () => now() + ms;
  }, 3 * 60_000);
  await setVisible(dana.page, true);
  await expect(row(dana.page, "Noa")).toContainText("Last seen 3 min ago");
  await expectBoth(dana.page);

  // Back from Waze, over a socket that never said it died: in within seconds,
  // and at the place she is now.
  await setVisible(noa.page, true);
  await noa.context.setGeolocation(HADERA);
  await expect(() => {
    expect(dana.heard.at(-1)).toContain(`"lat":${HADERA.latitude}`);
  }).toPass({ timeout: 8000 });
  await expect(row(dana.page, "Noa")).not.toContainText("Last seen");
  for (const { page } of [dana, noa]) {
    await expect(
      page.getByRole("heading", { name: "You're meeting here" }),
    ).toBeVisible();
    await expectBoth(page);
  }
});

test("the link opened in another browser brings the same person back, and the other phone says so", async ({
  browser,
}) => {
  // WhatsApp's browser stays open behind Safari, and counts as connected.
  const { dana, link } = await bothIn(browser);
  const safari = await phone(browser, HAIFA);
  await safari.page.goto(link);
  await safari.page.getByRole("button", { name: "I'm Noa" }).click();
  await expect(row(safari.page, "Noa")).toContainText("(you)");
  await expect(row(safari.page, "Noa")).not.toContainText("another browser");
  await expect(row(dana.page, "Noa")).toContainText("Rejoined just now");
  await expect(row(dana.page, "Noa")).not.toContainText("Last seen");
  await expectBoth(dana.page);
  await expectBoth(safari.page);
});

test("someone who takes my place shows on my own screen", async ({
  browser,
}) => {
  const { dana, link } = await bothIn(browser);
  const other = await phone(browser, HAIFA);
  await other.page.goto(link);
  await other.page.getByLabel("Your name").fill("Dana");
  await other.page.getByRole("button", { name: "Rejoin as Dana" }).click();
  await expect(row(other.page, "Dana")).toContainText("(you)");
  await expect(row(dana.page, "Dana")).toContainText(
    "Also opened in another browser",
  );
});
