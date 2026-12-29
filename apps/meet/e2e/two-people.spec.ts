/**
 * Two people, one link, through the real client, Worker and session object.
 * Dana's phone is in Tel Aviv, Noa's in Haifa.
 */
import {
  expect,
  test,
  type Browser,
  type WebSocketRoute,
} from "@playwright/test";
import { WITH_SERVICE, WITHOUT_SERVICE } from "../playwright.config";
import { MAP_STYLE } from "../src/map/style";
import {
  bothIn,
  expectAllInSight,
  HAIFA,
  join,
  phone,
  pin,
  row,
  start,
  TEL_AVIV,
} from "./phones";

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
    await expect(page.getByText("Near Hadera")).toBeVisible();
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
  // Servers write addresses to their logs, and the key opens the session.
  const addresses = [...dana.addresses, ...noa.addresses];
  expect(addresses.some((url) => url.endsWith("/ws"))).toBe(true);
  const key = link.replace(/^.*#/, "");
  expect(addresses.filter((url) => url.includes(key))).toEqual([]);
});

test("pick a place beside the midpoint, and agree on it", async ({
  browser,
}, testInfo) => {
  const { dana, noa } = await bothIn(browser);
  await dana.page.getByRole("button", { name: "Places nearby" }).click();
  const places = dana.page.getByRole("radiogroup", {
    name: "Places near the midpoint",
  });
  await expect(places.getByRole("radio")).toHaveCount(3);
  await expect(places.getByRole("radio", { name: "Café One" })).toBeChecked();
  await expect(places.getByText("Café · No extra time")).toBeVisible();
  await places.getByText("בר לדוגמה").click();
  await expect(places.getByRole("radio", { name: /^Bar/ })).toBeChecked();
  await expect(places.getByText("+3 min for you")).toBeVisible();
  await expect(places.getByText("+1 min for both")).toBeVisible();
  await expectAllInSight(dana.page, ["Midpoint"]);
  await expect(dana.page.getByText("Overture Maps Foundation")).toBeAttached();
  await testInfo.attach("places", {
    body: await dana.page.screenshot(),
    contentType: "image/png",
  });

  // Back and in again: the midpoint is where it was.
  await dana.page.getByRole("button", { name: "Back to the midpoint" }).click();
  await expect(row(dana.page, "Dana")).toContainText("40 min drive");
  await dana.page.getByRole("button", { name: "Places nearby" }).click();
  await places.getByText("בר לדוגמה").click();
  await dana.page.getByRole("button", { name: "Meet here" }).click();

  await expect(
    noa.page.getByRole("heading", { name: "Dana suggests meeting here" }),
  ).toBeVisible();
  await expect(noa.page.getByText("בר לדוגמה")).toBeVisible();
  await expect(row(noa.page, "Dana")).toContainText("43 min drive");
  await expect(row(noa.page, "Noa")).toContainText("41 min drive");
  await expect(
    noa.page.getByRole("link", { name: "Look it up" }),
  ).toHaveAttribute(
    "href",
    "https://www.google.com/maps/search/?api=1&query=place%202",
  );
  await noa.page.getByRole("button", { name: "Agree" }).click();
  for (const { page } of [dana, noa]) {
    await expect(
      page.getByRole("heading", { name: "You're meeting here" }),
    ).toBeVisible();
    await expect(page.getByText("בר לדוגמה")).toBeVisible();
    // The street it is on, and not its door.
    await expect(
      page.getByRole("link", { name: "Open in Waze" }),
    ).toHaveAttribute(
      "href",
      "https://waze.com/ul?ll=32.440000,34.911100&navigate=yes",
    );
  }
  expect([...dana.errors, ...noa.errors]).toEqual([]);
});

/** Noa's session can say at any moment that only the last `count` places are left. */
async function bothInWithPlaces(browser: Browser) {
  let keepPlaces = (_count: number): void => undefined;
  const both = await bothIn(browser, {
    onNoa: async (context) => {
      await context.routeWebSocket(/\/api\/sessions\//, (socket) => {
        const server = socket.connectToServer();
        let last = "";
        server.onMessage((message) => {
          const text = String(message);
          if (text.startsWith('{"t":"snapshot"')) last = text;
          socket.send(message);
        });
        keepPlaces = (count) => {
          const snapshot = JSON.parse(last) as { places: unknown[] };
          const places = count === 0 ? [] : snapshot.places.slice(-count);
          socket.send(JSON.stringify({ ...snapshot, places }));
        };
      });
    },
  });
  return { ...both, keepPlaces: (count: number) => keepPlaces(count) };
}

for (const { what, isOpen, left } of [
  { what: "when the button to them goes", isOpen: false, left: 0 },
  // Places are left, only not the picked one, which is the first.
  { what: "when their list closes", isOpen: true, left: 2 },
]) {
  test(`a tap meant for the places never sends the midpoint, ${what}`, async ({
    browser,
  }) => {
    const { dana, noa, keepPlaces } = await bothInWithPlaces(browser);
    const button = noa.page.getByRole("button", { name: "Places nearby" });
    const list = noa.page.getByRole("radiogroup");
    await expect(button).toBeVisible();
    if (isOpen) {
      await button.click();
      await expect(list.getByRole("radio")).toHaveCount(3);
    }
    // The finger lands the moment they are gone, where "Meet here" is now.
    await noa.page.evaluate((isOpen) => {
      const labelled = (label: string) =>
        [...document.querySelectorAll("button")].find(
          ({ textContent }) => textContent === label,
        );
      new MutationObserver((_changes, observer) => {
        const isThere = isOpen
          ? document.querySelector("[role=radiogroup]") !== null
          : labelled("Places nearby") !== undefined;
        if (isThere) return;
        observer.disconnect();
        const meetHere = labelled("Meet here");
        meetHere?.click();
        document.body.dataset.tapped = String(meetHere !== undefined);
      }).observe(document.body, { childList: true, subtree: true });
    }, isOpen);
    keepPlaces(left);
    await expect(noa.page.locator("body[data-tapped=true]")).toBeAttached();
    await expect(list).toBeHidden();
    await expect(button).toHaveCount(left === 0 ? 0 : 1);
    await noa.page.waitForTimeout(1000);
    const suggested = dana.page.getByRole("heading", {
      name: "Noa suggests meeting here",
    });
    await expect(suggested).toBeHidden();
    // And then it works again.
    await noa.page.getByRole("button", { name: "Meet here" }).click();
    await expect(suggested).toBeVisible();
  });
}

test("a tap meant for the midpoint never agrees to a suggestion that has just come", async ({
  browser,
}) => {
  const { dana, noa } = await bothIn(browser);
  const mine = noa.page.getByRole("button", { name: "Meet here" });
  await expect(mine).toBeVisible();
  // The finger lands the moment "Agree" is where "Meet here" was.
  await noa.page.evaluate(() => {
    new MutationObserver((_changes, observer) => {
      const agree = [...document.querySelectorAll("button")].find(
        ({ textContent }) => textContent === "Agree",
      );
      if (agree === undefined) return;
      observer.disconnect();
      agree.click();
      document.body.dataset.tapped = "true";
    }).observe(document.body, { childList: true, subtree: true });
  });
  await dana.page.getByRole("button", { name: "Meet here" }).click();
  await expect(noa.page.locator("body[data-tapped=true]")).toBeAttached();
  await noa.page.waitForTimeout(1000);
  const agreed = noa.page.getByRole("heading", { name: "You're meeting here" });
  await expect(agreed).toBeHidden();
  // And then it works.
  await noa.page.getByRole("button", { name: "Agree" }).click();
  await expect(agreed).toBeVisible();
});

test("a tap on how you travel counts, also the moment the places go", async ({
  browser,
}) => {
  const { dana, noa, keepPlaces } = await bothInWithPlaces(browser);
  await expect(
    noa.page.getByRole("button", { name: "Places nearby" }),
  ).toBeVisible();
  // As when the other person has just changed how they travel.
  await noa.page.evaluate(() => {
    const labelled = (label: string) =>
      [...document.querySelectorAll("button")].find(
        ({ textContent }) => textContent === label,
      );
    new MutationObserver((_changes, observer) => {
      if (labelled("Places nearby") !== undefined) return;
      observer.disconnect();
      labelled("Cycle")?.click();
    }).observe(document.body, { childList: true, subtree: true });
  });
  keepPlaces(0);
  await expect(noa.page.getByRole("button", { name: "Cycle" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(row(dana.page, "Noa")).toContainText("ride");
});

test("without a travel-time service the middle is labelled for what it is", async ({
  browser,
}) => {
  const { dana, noa } = await bothIn(browser, { base: WITHOUT_SERVICE });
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

  // There before the connection goes, so that it can be seen to stay.
  await expect(pin(noa.page, "Midpoint")).toBeVisible();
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

test("ending it for everyone ends it on both phones, and for the link", async ({
  browser,
}) => {
  const { dana, noa, link } = await bothIn(browser);
  await expect(row(dana.page, "Noa")).toBeVisible();
  await dana.page.getByRole("button", { name: "End for everyone" }).click();
  await dana.page.getByRole("button", { name: "Keep it" }).click();
  await expect(row(noa.page, "Dana")).toBeVisible();
  await dana.page.getByRole("button", { name: "End for everyone" }).click();
  await dana.page.getByRole("button", { name: "End it" }).click();
  for (const { page } of [dana, noa]) {
    await expect(
      page.getByRole("heading", { name: "This session has ended" }),
    ).toBeVisible();
    await expect(pin(page, /^(Dana|Noa)/)).toHaveCount(0);
  }
  const late = await phone(browser, HAIFA);
  await late.page.goto(link);
  await expect(
    late.page.getByRole("heading", {
      name: "This link doesn't open a session",
    }),
  ).toBeVisible();
});

test("the link goes through the phone's own share sheet where there is one", async ({
  browser,
}) => {
  const dana = await phone(browser, TEL_AVIV);
  await dana.page.addInitScript(() => {
    const shared: unknown[] = [];
    Object.assign(window, { shared });
    Object.assign(navigator, {
      canShare: () => true,
      share: (what: unknown) => {
        shared.push(what);
        return Promise.reject(new DOMException("closed", "AbortError"));
      },
    });
  });
  const link = await start(dana.page, WITH_SERVICE, "Dana");
  await dana.page.getByRole("button", { name: "Send the link" }).click();
  const shared = await dana.page.evaluate(() => Reflect.get(window, "shared"));
  expect(shared).toEqual([
    { url: link, text: expect.stringContaining("meet halfway") },
  ]);
  expect(dana.errors).toEqual([]);
});

test("WhatsApp's preview has a picture and says nothing about the session", async ({
  request,
}) => {
  const created = await request.post(`${WITH_SERVICE}/api/sessions`);
  const { code, key } = (await created.json()) as { code: string; key: string };
  const get = (path: string) =>
    request.get(`${WITH_SERVICE}${path}`, {
      headers: { "user-agent": "WhatsApp/2.26.50 A" },
    });
  const answer = await get(`/m/${code}`);
  const html = await answer.text();
  expect(html).toContain('content="Let\'s meet halfway"');
  expect(html).not.toContain(code);
  expect(html).not.toContain(key);
  expect(html, "the same for a session that never was").toBe(
    await (await get("/m/ZZZZZZ")).text(),
  );
  // The page keeps its security rules although the Worker hands it over.
  expect(answer.headers()["content-security-policy"]).toContain(
    "default-src 'none'",
  );

  const address = /property="og:image" content="([^"]+)"/.exec(html)?.[1];
  expect(address).toBe(`${WITH_SERVICE}/preview.png`);
  const picture = await request.get(address ?? "");
  expect(picture.headers()["content-type"]).toBe("image/png");
  // WhatsApp leaves out a picture much over this.
  expect((await picture.body()).length).toBeLessThan(300_000);
});

test("the privacy page opens from the first screen, and the app keeps its own", async ({
  browser,
}) => {
  const { page, context, errors } = await phone(browser, TEL_AVIV);
  await page.goto(WITH_SERVICE);
  const opening = context.waitForEvent("page");
  await page.getByRole("link", { name: "Privacy" }).click();
  const privacy = await opening;
  await expect(
    privacy.getByRole("heading", { name: "What is stored, and for how long" }),
  ).toBeVisible();
  const width = await privacy.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(width, "nothing sticks out on a phone").toBeLessThanOrEqual(0);
  await expect(page.getByRole("button", { name: "Start" })).toBeVisible();
  expect(errors).toEqual([]);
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
    layer.type === "symbol" && layer.layout?.["text-font"] !== undefined
      ? [layer.layout["text-font"] as string[]]
      : [],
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

test("the map's credits are read out in full, then fold into their button", async ({
  browser,
}) => {
  const { page } = await phone(browser, TEL_AVIV);
  await page.goto(WITH_SERVICE);
  const credits = page.locator(".maplibregl-ctrl-attrib");
  const link = credits.getByRole("link", { name: /OpenStreetMap/ });
  await expect(link).toBeVisible();
  // OpenStreetMap asks for five seconds in sight.
  await page.waitForTimeout(5000);
  await expect(link).toBeVisible({ timeout: 1 });
  await expect(link).toBeHidden({ timeout: 10_000 });
  await credits.locator("summary").click();
  await expect(link).toBeVisible();
});

test("the map comes even when the session never answers", async ({
  browser,
}) => {
  const { page, context } = await phone(browser, TEL_AVIV);
  // Connected, and silent.
  await context.routeWebSocket(/\/api\/sessions\//, () => undefined);
  await page.goto(`${WITH_SERVICE}/m/ABCDEF#${"A".repeat(22)}`);
  await expect(page.locator("main h1")).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(page.locator("canvas")).toHaveCount(0);
  // 4 seconds, and the time to load it. A silent socket is given up after 10.
  await expect(page.locator("canvas")).toBeVisible({ timeout: 6000 });
  await expect(page.getByLabel("Your name")).toBeHidden();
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
