import { describe, expect, it } from "vitest";
import type { Origin } from "../../src/core/types";
import { findMeeting, type FairPointConfig } from "../../src/fair-point";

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

describe("asking for a fair point", () => {
  it("sends the contract's request: ids, places and modes, and nothing else", async () => {
    const { requests, fetchFn } = service(200, ANSWER);
    await findMeeting(ORIGINS, NOW, CONFIG, fetchFn);
    const [request] = requests;
    expect(request?.url).toBe("https://fair-point.test/v1/fair-point");
    expect(request?.method).toBe("POST");
    expect(request?.headers.get("authorization")).toBe("Bearer secret");
    expect(request?.headers.get("content-type")).toBe("application/json");
    expect(await request?.json()).toEqual({ people: ORIGINS });
  });

  it("returns the point with each person's time, in the mode asked about", async () => {
    const { fetchFn } = service(200, ANSWER);
    expect(await findMeeting(ORIGINS, NOW, CONFIG, fetchFn)).toEqual({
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

  it("says why there is no point, when the service knows", async () => {
    const outside = service(422, { error: "outside-area", id: "m2" });
    expect(await findMeeting(ORIGINS, NOW, CONFIG, outside.fetchFn)).toEqual({
      kind: "none",
      reason: "outside-area",
      memberId: "m2",
      at: NOW,
    });
    const nowhere = service(422, { error: "no-fair-point" });
    expect(await findMeeting(ORIGINS, NOW, CONFIG, nowhere.fetchFn)).toEqual({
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
    expect(await findMeeting(ORIGINS, NOW, CONFIG, fetchFn)).toBeNull();
  });

  it("is null when the network fails, and when no service is configured", async () => {
    const down = () => Promise.reject(new TypeError("network"));
    expect(await findMeeting(ORIGINS, NOW, CONFIG, down)).toBeNull();
    const { requests, fetchFn } = service(200, ANSWER);
    expect(await findMeeting(ORIGINS, NOW, null, fetchFn)).toBeNull();
    expect(requests).toHaveLength(0);
  });
});
