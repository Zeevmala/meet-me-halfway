import { describe, expect, it, vi } from "vitest";
import type { Origin } from "../../src/core/types";
import {
  fairPointConfig,
  findMeeting,
  findPlaces,
  type FairPointConfig,
} from "../../src/fair-point";

const NOW = Date.UTC(2026, 11, 26, 20, 0, 0);
const ORIGINS: readonly Origin[] = [
  { id: "m1", lat: 32.0853, lng: 34.7818, mode: "driving" },
  { id: "m2", lat: 32.794, lng: 34.9896, mode: "cycling" },
];
const CONFIG: FairPointConfig = {
  url: "https://fair-point.test",
  token: "secret",
};
const ANSWER = {
  v: 1,
  point: { lat: 32.44, lng: 34.91 },
  people: [
    { id: "m1", seconds: 2410 },
    { id: "m2", seconds: 2385 },
  ],
  basis: "free-flow",
  dataDate: "2026-12-25",
};

function service(status: number, body: unknown) {
  const requests: Request[] = [];
  const fetchFn = (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return Promise.resolve(Response.json(body, { status }));
  };
  return { requests, fetchFn };
}

describe("the service's address", () => {
  const at = (url: string) =>
    fairPointConfig({ FAIR_POINT_URL: url, FAIR_POINT_TOKEN: "secret" });

  it.each([
    "https://fair-point.test",
    "http://localhost:8000",
    "http://127.0.0.1:8000",
    "http://[::1]:8000",
  ])("is used when it is %s", (url) => {
    expect(at(url)).toEqual({ url, token: "secret" });
  });

  // Each of these would carry people's places and the token in the clear.
  it.each([
    "http://fair-point.test",
    "http://localhost.fair-point.test",
    "http://192.168.1.20:8000",
    "ftp://localhost",
    "fair-point.test",
  ])("is not used when it is %s", (url) => {
    const log = vi.spyOn(console, "error").mockReturnValue(undefined);
    expect(at(url)).toBeNull();
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  it("may be missing", () => {
    expect(fairPointConfig({})).toBeNull();
    expect(at("")).toBeNull();
  });
});

describe("asking for a fair point", () => {
  it("sends the contract's request: ids, places and modes, and nothing else", async () => {
    const { requests, fetchFn } = service(200, ANSWER);
    await findMeeting(ORIGINS, null, NOW, CONFIG, fetchFn);
    const [request] = requests;
    expect(request?.url).toBe("https://fair-point.test/v1/fair-point");
    expect(request?.method).toBe("POST");
    expect(request?.headers.get("authorization")).toBe("Bearer secret");
    expect(request?.headers.get("content-type")).toBe("application/json");
    expect(await request?.json()).toEqual({ people: ORIGINS });
  });

  it("returns the point with each person's time, in the mode asked about", async () => {
    const { fetchFn } = service(200, ANSWER);
    expect(await findMeeting(ORIGINS, null, NOW, CONFIG, fetchFn)).toEqual({
      kind: "point",
      lat: 32.44,
      lng: 34.91,
      basis: "free-flow",
      times: [
        { memberId: "m1", mode: "driving", seconds: 2410 },
        { memberId: "m2", mode: "cycling", seconds: 2385 },
      ],
      at: NOW,
    });
  });

  it("sends the point on the screen, and takes a kept one as that very point", async () => {
    const current = { lat: 32.4400004, lng: 34.9100004 };
    const { requests, fetchFn } = service(200, { ...ANSWER, kept: true });
    const meeting = await findMeeting(ORIGINS, current, NOW, CONFIG, fetchFn);
    expect(await requests[0]?.json()).toEqual({ people: ORIGINS, current });
    expect(meeting).toMatchObject({
      ...current,
      times: [{ seconds: 2410 }, { seconds: 2385 }],
    });
  });

  it("takes the new point when the one on the screen was not kept", async () => {
    const current = { lat: 32.5, lng: 34.95 };
    const { fetchFn } = service(200, { ...ANSWER, kept: false });
    expect(
      await findMeeting(ORIGINS, current, NOW, CONFIG, fetchFn),
    ).toMatchObject(ANSWER.point);
  });

  it("says why there is no point, when the service knows", async () => {
    const outside = service(422, { error: "outside-area", id: "m2" });
    expect(
      await findMeeting(ORIGINS, null, NOW, CONFIG, outside.fetchFn),
    ).toEqual({
      kind: "none",
      reason: "outside-area",
      memberId: "m2",
      at: NOW,
    });
    const nowhere = service(422, { error: "no-fair-point" });
    expect(
      await findMeeting(ORIGINS, null, NOW, CONFIG, nowhere.fetchFn),
    ).toEqual({
      kind: "none",
      reason: "no-fair-point",
      memberId: null,
      at: NOW,
    });
  });

  it.each([
    ["busy", 503, { error: "busy" }],
    ["a wrong token", 401, { error: "unauthorized" }],
    ["an unknown refusal", 422, { error: "something-new" }],
    ["another version", 200, { ...ANSWER, v: 2 }],
    ["a person missing", 200, { ...ANSWER, people: [ANSWER.people[0]] }],
    ["a place off the globe", 200, { ...ANSWER, point: { lat: 95, lng: 0 } }],
    [
      "a time that is no time",
      200,
      { ...ANSWER, people: [{ id: "m1", seconds: -1 }, ANSWER.people[1]] },
    ],
    ["an answer with another shape", 200, []],
  ])("is null for %s", async (_name, status, body) => {
    const { fetchFn } = service(status, body);
    expect(await findMeeting(ORIGINS, null, NOW, CONFIG, fetchFn)).toBeNull();
  });

  it("is null when the network fails, and when no service is configured", async () => {
    const down = () => Promise.reject(new TypeError("network"));
    expect(await findMeeting(ORIGINS, null, NOW, CONFIG, down)).toBeNull();
    const { requests, fetchFn } = service(200, ANSWER);
    expect(await findMeeting(ORIGINS, null, NOW, null, fetchFn)).toBeNull();
    expect(requests).toHaveLength(0);
  });
});

describe("asking for places", () => {
  const POINT = { lat: 32.0771, lng: 34.7745 };
  const PLACE = {
    id: "osm:n123",
    kind: "cafe",
    name: null,
    localName: "קפה נחת",
    lat: 32.0776,
    lng: 34.7741,
    stop: { lat: 32.0775, lng: 34.7743 },
    walkSeconds: 14,
    mapsQuery: "קפה נחת, דיזנגוף 1, תל אביב",
    people: [
      { id: "m1", seconds: 610, extraSeconds: 45 },
      { id: "m2", seconds: 580, extraSeconds: -20 },
    ],
  };
  const NEAR = {
    v: 1,
    point: POINT,
    places: [PLACE],
    basis: "free-flow",
    dataDate: "2026-12-25",
  };
  const listed = async (body: unknown, status = 200) =>
    findPlaces(ORIGINS, POINT, CONFIG, service(status, body).fetchFn);

  it("sends the contract's request: people and the point, and nothing else", async () => {
    const { requests, fetchFn } = service(200, NEAR);
    // The point as the session holds it has more to it than coordinates.
    await findPlaces(ORIGINS, { ...POINT, at: NOW } as never, CONFIG, fetchFn);
    expect(requests[0]?.url).toBe("https://fair-point.test/v1/places");
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer secret");
    expect(await requests[0]?.json()).toEqual({
      people: ORIGINS,
      point: POINT,
    });
  });

  it("returns what a phone needs of each place", async () => {
    expect(await listed(NEAR)).toEqual([
      {
        id: "osm:n123",
        kind: "cafe",
        name: null,
        localName: "קפה נחת",
        lat: 32.0776,
        lng: 34.7741,
        stop: { lat: 32.0775, lng: 34.7743 },
        mapsQuery: "קפה נחת, דיזנגוף 1, תל אביב",
        costs: [
          { memberId: "m1", extraSeconds: 45 },
          { memberId: "m2", extraSeconds: -20 },
        ],
      },
    ]);
  });

  it("takes an empty list for an answer, and anything else for none", async () => {
    expect(await listed({ ...NEAR, places: [] })).toEqual([]);
    for (const body of [
      { ...NEAR, v: 2 },
      { ...NEAR, basis: "traffic" },
      { ...NEAR, point: { ...POINT, lat: 32.0772 } },
      { ...NEAR, places: null },
      [],
    ]) {
      expect(await listed(body)).toBeNull();
    }
    expect(await listed(NEAR, 503)).toBeNull();
    expect(await listed({ error: "outside-area", id: "m1" }, 422)).toBeNull();
    expect(
      await findPlaces(ORIGINS, POINT, null, () => Promise.reject(new Error())),
    ).toBeNull();
    expect(
      await findPlaces(ORIGINS, POINT, CONFIG, () =>
        Promise.reject(new Error("offline")),
      ),
    ).toBeNull();
  });

  // Such a service would say the same every half minute.
  it("takes a service that doesn't know the question for one with no places", async () => {
    expect(await listed({ error: "not-found" }, 404)).toEqual([]);
  });

  it("leaves out a place it can't read, or has already, and keeps the rest", async () => {
    const places = [
      { ...PLACE, id: "a b" },
      { ...PLACE, id: "osm:n1", lat: 91 },
      { ...PLACE, id: "osm:n2", stop: null },
      { ...PLACE, id: "osm:n3", mapsQuery: " " },
      { ...PLACE, id: "osm:n4", people: PLACE.people.slice(1) },
      PLACE,
      PLACE,
      { ...PLACE, id: "osm:n5", kind: "volcano", name: "Two\n  lines" },
      // Half of a pair, which no web address can hold.
      { ...PLACE, id: "osm:n6", mapsQuery: "bar \ud83c" },
    ];
    expect(await listed({ ...NEAR, places })).toMatchObject([
      { id: "osm:n123", kind: "cafe" },
      { id: "osm:n5", kind: "place", name: "Two lines" },
      { id: "osm:n6", mapsQuery: "bar \ufffd" },
    ]);
  });

  it("never lists more than there is room for", async () => {
    const places = Array.from({ length: 20 }, (_, n) => ({
      ...PLACE,
      id: `osm:n${n}`,
    }));
    expect(await listed({ ...NEAR, places })).toHaveLength(6);
  });
});
