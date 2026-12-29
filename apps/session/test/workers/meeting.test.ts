/**
 * The meeting point through the real Worker and Durable Object, with the fair
 * point service faked at `fetch`, and the link's secret at the front door.
 */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Snapshot } from "../../src/core/types";
import {
  connect,
  createSession,
  dial,
  join,
  NOTHING_HERE,
  resume,
  stubFor,
  token,
  turnedAway,
  type Link,
} from "./client";

const TEL_AVIV = { lat: 32.0853, lng: 34.7818, accuracyM: 12 };
const HAIFA = { lat: 32.794, lng: 34.9896, accuracyM: 20 };
const POINT = { lat: 32.4412, lng: 34.9101 };

interface Asked {
  current?: { lat: number; lng: number };
  point?: { lat: number; lng: number };
  people: { id: string; lat: number; lng: number; mode: string }[];
}

let asked: Asked[] = [];
let respond: (body: Asked) => Response | Promise<Response>;
/** What was asked about places, apart from the searches. */
let askedPlaces: Asked[] = [];
let respondPlaces: (body: Asked) => Response | Promise<Response>;

function near({ people, point }: Asked): Response {
  return Response.json({
    v: 1,
    point,
    places: [
      {
        id: "osm:n1",
        kind: "cafe",
        name: "Café Nahat",
        localName: null,
        lat: 32.442,
        lng: 34.911,
        stop: { lat: 32.4421, lng: 34.9111 },
        walkSeconds: 14,
        mapsQuery: "Café Nahat, Hadera",
        people: people.map(({ id }) => ({
          id,
          seconds: 2520,
          extraSeconds: 120,
        })),
      },
    ],
    basis: "free-flow",
    dataDate: null,
  });
}

function found({ people, current }: Asked, point = current ?? POINT): Response {
  return Response.json({
    v: 1,
    kept: point === current,
    point,
    people: people.map(({ id }, index) => ({ id, seconds: 2400 + index })),
    basis: "free-flow",
    dataDate: null,
  });
}

beforeEach(() => {
  asked = [];
  respond = (body) => found(body);
  askedPlaces = [];
  respondPlaces = near;
  env.FAIR_POINT_URL = "https://fair-point.test";
  env.FAIR_POINT_TOKEN = "secret";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const call = new Request(input, init);
    const body = await call.json<Asked>();
    if (call.url === "https://fair-point.test/v1/places") {
      askedPlaces.push(body);
      return respondPlaces(body);
    }
    expect(call.url).toBe("https://fair-point.test/v1/fair-point");
    asked.push(body);
    return respond(body);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  delete env.FAIR_POINT_URL;
  delete env.FAIR_POINT_TOKEN;
});

async function twoPlaced() {
  const link = await createSession();
  const dana = await join(link, 1, "Dana");
  const noa = await join(link, 2, "Noa");
  dana.client.send({ t: "position", ...TEL_AVIV });
  noa.client.send({ t: "position", ...HAIFA });
  return { link, dana, noa };
}

const HOUR_MS = 60 * 60 * 1000;

function timeUntilAlarm(link: Link): Promise<number> {
  return runInDurableObject(stubFor(link), async (_object, state) => {
    const alarm = await state.storage.getAlarm();
    if (alarm === null) throw new Error("no alarm");
    return alarm - Date.now();
  });
}

const hasMeeting = (snapshot: Snapshot) => snapshot.meeting !== null;

describe("the fair point", () => {
  it("reaches both phones, with each person's time", async () => {
    const { dana, noa } = await twoPlaced();
    const seen = await dana.client.until(hasMeeting);
    expect(seen.meeting).toMatchObject({
      kind: "point",
      ...POINT,
      basis: "free-flow",
      times: [
        { memberId: "m1", mode: "driving", seconds: 2400 },
        { memberId: "m2", mode: "driving", seconds: 2401 },
      ],
    });
    expect((await noa.client.until(hasMeeting)).meeting).toEqual(seen.meeting);
    expect(asked).toHaveLength(1);
    expect(Object.keys(asked[0]?.people[0] ?? {}).sort()).toEqual([
      "id",
      "lat",
      "lng",
      "mode",
    ]);
  });

  it("is asked for once more when a mode changed while it was being found", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    respond = async (body) => {
      if (asked.length === 1) await held;
      return found(body);
    };
    const { dana } = await twoPlaced();
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    dana.client.send({ t: "mode", mode: "walking" });
    await dana.client.until((s) => s.members[0]?.mode === "walking");
    release();
    const seen = await dana.client.until(hasMeeting);
    expect(asked).toHaveLength(2);
    expect(asked[1]?.people[0]?.mode).toBe("walking");
    expect(seen.meeting).toMatchObject({ times: [{ mode: "walking" }, {}] });
  });

  it("is the labelled middle by distance when the service is down", async () => {
    respond = () => Response.json({ error: "busy" }, { status: 503 });
    const { dana } = await twoPlaced();
    const seen = await dana.client.until(hasMeeting);
    expect(seen.meeting).toMatchObject({ basis: "straight-line", times: [] });
    expect(asked).toHaveLength(1);
  });

  it("is kept when the service goes down later", async () => {
    const { dana } = await twoPlaced();
    const before = await dana.client.until(hasMeeting);
    respond = () => Response.json({ error: "busy" }, { status: 503 });
    dana.client.send({ t: "position", ...TEL_AVIV, lat: TEL_AVIV.lat + 0.01 });
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    const after = await dana.client.until((s) => s.seq >= before.seq + 2);
    expect(after.meeting).toEqual(before.meeting);
  });

  it("is held still for someone who moves, and looked for afresh after a mode change", async () => {
    const { dana } = await twoPlaced();
    const first = await dana.client.until(hasMeeting);
    expect(asked[0]).not.toHaveProperty("current");

    dana.client.send({ t: "position", ...TEL_AVIV, lat: TEL_AVIV.lat + 0.01 });
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(asked[1]?.current).toEqual(POINT);
    const second = await dana.client.until((s) => s.seq >= first.seq + 2);
    expect(second.meeting).toMatchObject(POINT);

    dana.client.send({ t: "mode", mode: "walking" });
    await vi.waitFor(() => expect(asked).toHaveLength(3));
    expect(asked[2]).not.toHaveProperty("current");
  });

  it("is a reason when someone is outside the covered area", async () => {
    respond = () =>
      Response.json({ error: "outside-area", id: "m2" }, { status: 422 });
    const { dana } = await twoPlaced();
    expect((await dana.client.until(hasMeeting)).meeting).toMatchObject({
      kind: "none",
      reason: "outside-area",
      memberId: "m2",
    });
  });

  it("is still there for someone who drops and comes back", async () => {
    const { link, dana, noa } = await twoPlaced();
    const seen = await dana.client.until(hasMeeting);
    noa.client.drop();
    await dana.client.until((s) => s.members[1]?.connected === false);
    const back = await resume(link, 2);
    expect(back.welcome.snapshot.meeting).toEqual(seen.meeting);
  });
});

describe("places beside the point", () => {
  const hasPlaces = (snapshot: Snapshot) => snapshot.places.length > 0;

  it("come after the point, once, and can be agreed on", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    respondPlaces = async (body) => {
      await held;
      return near(body);
    };
    const { dana, noa } = await twoPlaced();
    const first = await dana.client.until(hasMeeting);
    expect(first.places).toEqual([]);
    release();
    const { places, meeting } = await dana.client.until(hasPlaces);
    expect(meeting).toEqual(first.meeting);
    expect((await noa.client.until(hasPlaces)).places).toEqual(places);
    expect(askedPlaces).toHaveLength(1);
    expect(askedPlaces[0]?.point).toEqual(POINT);

    const { id: placeId, lat, lng } = places[0] ?? { id: "", lat: 0, lng: 0 };
    dana.client.send({ t: "propose", lat, lng, placeId });
    const { proposal } = await noa.client.until((s) => s.proposal !== null);
    expect(proposal).toMatchObject({
      venue: { name: "Café Nahat" },
      estimate: { times: [{ seconds: 2520 }, { seconds: 2521 }] },
    });
    noa.client.send({ t: "accept", proposalId: proposal?.id ?? "" });
    const agreed = await dana.client.until((s) => s.destination !== null);
    expect(agreed.destination).toMatchObject({
      lat,
      lng,
      venue: { stop: { lat: 32.4421, lng: 34.9111 } },
    });
    expect(agreed.places).toEqual([]);
  });

  it("leave the point alone when the service has none, or doesn't know the question", async () => {
    respondPlaces = () =>
      Response.json({ error: "not-found" }, { status: 404 });
    const { link, dana } = await twoPlaced();
    const first = await dana.client.until(hasMeeting);
    await vi.waitFor(() => expect(askedPlaces).toHaveLength(1));
    const after = await dana.client.until((s) => s.seq > first.seq);
    expect(after.meeting).toEqual(first.meeting);
    expect(after.places).toEqual([]);
    dana.client.send({ t: "position", ...TEL_AVIV });
    await dana.client.until((s) => s.seq > after.seq);
    expect(askedPlaces).toHaveLength(1);
    // It is no failure, so nobody waits for another try.
    expect(await timeUntilAlarm(link)).toBeGreaterThan(HOUR_MS);
  });
});

describe("a search that failed", () => {
  const down = () => Response.json({ error: "busy" }, { status: 503 });

  /** Half a minute goes by, and the session's alarm rings. */
  async function halfAMinuteLater(link: Link): Promise<void> {
    const later = Date.now() + 31_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect(await runDurableObjectAlarm(stubFor(link))).toBe(true);
  }

  it("is tried again after half a minute, though nobody says a thing", async () => {
    respond = down;
    const { link, dana } = await twoPlaced();
    const standIn = await dana.client.until(hasMeeting);
    expect(standIn.meeting).toMatchObject({ basis: "straight-line" });
    await vi.waitFor(async () =>
      expect(await timeUntilAlarm(link)).toBeLessThanOrEqual(30_000),
    );
    respond = (body) => found(body);
    await halfAMinuteLater(link);
    const seen = await dana.client.until(
      ({ meeting }) =>
        meeting?.kind === "point" && meeting.basis === "free-flow",
    );
    expect(seen.meeting).toMatchObject(POINT);
    expect(asked).toHaveLength(2);
    await vi.waitFor(async () =>
      expect(await timeUntilAlarm(link)).toBeGreaterThan(HOUR_MS),
    );
  });

  it("is tried again for the places too, and again if that fails", async () => {
    respondPlaces = down;
    const { link, dana } = await twoPlaced();
    await dana.client.until(hasMeeting);
    const isArmed = async () =>
      expect(await timeUntilAlarm(link)).toBeLessThanOrEqual(30_000);
    await vi.waitFor(isArmed);
    await halfAMinuteLater(link);
    expect(askedPlaces).toHaveLength(2);
    await isArmed();
    expect(asked).toHaveLength(1);
  });

  it("waits for the next message when nobody has the page open", async () => {
    respond = down;
    const { link, dana, noa } = await twoPlaced();
    await dana.client.until(hasMeeting);
    dana.client.drop();
    noa.client.drop();
    await vi.waitFor(async () => {
      await runDurableObjectAlarm(stubFor(link));
      expect(await timeUntilAlarm(link)).toBeGreaterThan(HOUR_MS);
    });
    expect(asked).toHaveLength(1);
  });
});

describe("the link's secret", () => {
  it("opens the session, and a wrong one looks like no session at all", async () => {
    const link = await createSession();
    expect((await connect(link)).hello.roster).toEqual([]);
    const wrong = { ...link, key: "A".repeat(22) };
    expect(await turnedAway(wrong)).toEqual(NOTHING_HERE);
    expect(await turnedAway({ ...link, key: "" })).toEqual(NOTHING_HERE);
    expect(await turnedAway({ ...link, code: "ZZZZZZ" })).toEqual(NOTHING_HERE);
  });

  it("comes first: nothing else is listened to before it", async () => {
    const link = await createSession();
    const client = await dial(link);
    client.send({ t: "join", token: token(1), name: "Dana" });
    expect(await client.closed()).toBe(NOTHING_HERE.code);
    expect(client.messages).toEqual(NOTHING_HERE.said);
    expect((await connect(link)).hello.roster).toEqual([]);
  });

  it("is never in what a phone is sent", async () => {
    const link = await createSession();
    const { client } = await join(link, 1, "Dana");
    client.send({ t: "position", ...TEL_AVIV });
    await client.until((s) => s.members[0]?.position !== null);
    expect(JSON.stringify(client.messages)).not.toContain(link.key);
  });
});

describe("a phone asking whether its socket is alive", () => {
  it("gets pong", async () => {
    const { client } = await connect(await createSession());
    const pong = client.nextPong();
    client.sendRaw("ping");
    expect(await pong).toBe("pong");
  });
});
