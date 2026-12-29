import { describe, expect, it } from "vitest";
import { distanceM } from "../../src/core/geo";
import { readKeepOut, type KeepOut } from "../../src/core/keep-out";
import { heldPoint, searchWanted } from "../../src/core/meeting";
import { snapshotOf } from "../../src/core/session";
import {
  LIMITS,
  type Meeting,
  type MeetingPoint,
  type Origin,
  type SessionState,
} from "../../src/core/types";
import { Sim, T0, token } from "./sim";

const TEL_AVIV = { lat: 32.0853, lng: 34.7818, accuracyM: 12 };
const HAIFA = { lat: 32.794, lng: 34.9896, accuracyM: 20 };
// CRS: one degree of latitude is about 111.2 km on WGS84.
const METRES_PER_DEGREE_LAT = 111_195;

function found(at = T0): Meeting {
  return {
    kind: "point",
    lat: 32.44,
    lng: 34.91,
    basis: "free-flow",
    times: [
      { memberId: "m1", mode: "driving", seconds: 2410 },
      { memberId: "m2", mode: "cycling", seconds: 2385 },
    ],
    at,
  };
}

function elsewhere(): Meeting {
  return {
    kind: "point",
    lat: 32.5,
    lng: 34.95,
    basis: "free-flow",
    times: [
      { memberId: "m1", mode: "driving", seconds: 2500 },
      { memberId: "m2", mode: "cycling", seconds: 2490 },
    ],
    at: T0,
  };
}

function stateOf(sim: Sim): SessionState {
  const { state } = sim.runtime;
  if (state === null) throw new Error("no session");
  return state;
}

function wanted(sim: Sim): readonly Origin[] | null {
  return searchWanted(stateOf(sim), sim.now);
}

/** Dana in Tel Aviv and Noa in Haifa, both placed, nothing asked yet. */
function placed(keepOut?: KeepOut): Sim {
  const sim = new Sim("ABCDEF", keepOut);
  sim.open("a");
  sim.open("b");
  sim.send("a", { t: "join", token: token(1), name: "Dana" });
  sim.send("b", { t: "join", token: token(2), name: "Noa", mode: "cycling" });
  sim.send("a", { t: "position", ...TEL_AVIV });
  sim.send("b", { t: "position", ...HAIFA });
  return sim;
}

/** The same, with the service's answer in. */
function answered(meeting: Meeting | null = found()): Sim {
  const sim = placed();
  const origins = wanted(sim);
  if (origins === null) throw new Error("no search wanted");
  sim.apply({ kind: "answer", origins, meeting });
  return sim;
}

describe("when a search is wanted", () => {
  it("waits for two people with a position", () => {
    const sim = new Sim();
    sim.open("a");
    sim.open("b");
    sim.send("a", { t: "join", token: token(1), name: "Dana" });
    sim.send("a", { t: "position", ...TEL_AVIV });
    expect(wanted(sim)).toBeNull();
    sim.send("b", { t: "join", token: token(2), name: "Noa" });
    expect(wanted(sim)).toBeNull();
    sim.send("b", { t: "position", ...HAIFA });
    expect(wanted(sim)).toEqual([
      { id: "m1", lat: TEL_AVIV.lat, lng: TEL_AVIV.lng, mode: "driving" },
      { id: "m2", lat: HAIFA.lat, lng: HAIFA.lng, mode: "driving" },
    ]);
  });

  it("is satisfied by an answer, and by a reason there is none", () => {
    expect(wanted(answered())).toBeNull();
    expect(
      wanted(
        answered({
          kind: "none",
          reason: "no-fair-point",
          memberId: null,
          at: T0,
        }),
      ),
    ).toBeNull();
  });

  it("asks again when a travel mode changes", () => {
    const sim = answered();
    sim.send("b", { t: "mode", mode: "walking" });
    expect(wanted(sim)?.[1]?.mode).toBe("walking");
  });

  it("asks again when a third person is placed", () => {
    const sim = answered();
    sim.open("c");
    sim.send("c", { t: "join", token: token(3), name: "Omer" });
    expect(wanted(sim)).toBeNull();
    sim.send("c", { t: "position", ...TEL_AVIV });
    expect(wanted(sim)).toHaveLength(3);
  });

  it("holds still for small moves and asks again for large ones", () => {
    const moved = (metres: number) => {
      const sim = answered();
      sim.send("a", {
        t: "position",
        ...TEL_AVIV,
        lat: TEL_AVIV.lat + metres / METRES_PER_DEGREE_LAT,
      });
      return wanted(sim);
    };
    expect(moved(290)).toBeNull();
    expect(moved(310)).not.toBeNull();
  });

  it("uses a smaller step for people close together", () => {
    const sim = placed();
    // 1 km apart: the step is 10% of that.
    sim.send("b", {
      t: "position",
      ...TEL_AVIV,
      lat: TEL_AVIV.lat + 1000 / METRES_PER_DEGREE_LAT,
    });
    const origins = wanted(sim);
    if (origins === null) throw new Error("no search wanted");
    sim.apply({ kind: "answer", origins, meeting: found() });
    const step = (metres: number) =>
      sim.send("a", {
        t: "position",
        ...TEL_AVIV,
        lat: TEL_AVIV.lat - metres / METRES_PER_DEGREE_LAT,
      });
    step(90);
    expect(wanted(sim)).toBeNull();
    step(110);
    expect(wanted(sim)).not.toBeNull();
  });

  it("asks again some time after a failure, and not before", () => {
    const failed = answered(null);
    expect(wanted(failed)).toBeNull();
    failed.now += LIMITS.searchRetryMs - 1;
    expect(wanted(failed)).toBeNull();
    failed.now += 1;
    expect(wanted(failed)).not.toBeNull();

    const real = answered();
    real.now += LIMITS.searchRetryMs;
    expect(wanted(real)).toBeNull();
  });

  it("does not hold a failure against a new travel mode", () => {
    const sim = answered(null);
    sim.send("b", { t: "mode", mode: "walking" });
    expect(wanted(sim)).not.toBeNull();
  });

  it("never looks under a locked place, and looks again once it is unlocked", () => {
    const sim = answered();
    sim.send("a", { t: "propose", lat: 32.44, lng: 34.91 });
    const proposalId = stateOf(sim).proposal?.id ?? "";
    sim.send("b", { t: "accept", proposalId });
    expect(stateOf(sim).destination).not.toBeNull();
    sim.send("b", { t: "mode", mode: "walking" });
    expect(wanted(sim)).toBeNull();
    sim.send("a", { t: "unlock" });
    expect(wanted(sim)).not.toBeNull();
  });
});

describe("an answer", () => {
  it("reaches everyone in the snapshot, without what it was asked with", () => {
    const sim = answered();
    const snapshot = snapshotOf(sim.runtime, sim.now);
    expect(snapshot?.meeting).toEqual(found());
    expect(JSON.stringify(snapshot)).not.toContain("askedFor");
    expect(sim.inbox.get("a")?.at(-1)).toMatchObject({
      t: "snapshot",
      meeting: { kind: "point" },
    });
  });

  it("is dropped when a mode changed while it was being found", () => {
    const sim = placed();
    const origins = wanted(sim);
    if (origins === null) throw new Error("no search wanted");
    sim.send("a", { t: "mode", mode: "walking" });
    sim.apply({ kind: "answer", origins, meeting: found() });
    expect(stateOf(sim).meeting).toBeNull();
    expect(wanted(sim)?.[0]?.mode).toBe("walking");
  });

  it("is dropped when a place was agreed meanwhile", () => {
    const sim = answered();
    const origins = stateOf(sim).asked?.origins ?? [];
    sim.send("a", { t: "propose", lat: 32.44, lng: 34.91 });
    const proposalId = stateOf(sim).proposal?.id ?? "";
    sim.send("b", { t: "accept", proposalId });
    sim.apply({ kind: "answer", origins, meeting: elsewhere() });
    expect(stateOf(sim).meeting).toEqual(found());
  });

  it("does nothing once the session is gone", () => {
    const sim = placed();
    const origins = wanted(sim) ?? [];
    sim.expire();
    expect(
      sim.apply({ kind: "answer", origins, meeting: found() }).send,
    ).toEqual([]);
  });
});

describe("the point to hold still", () => {
  const held = (sim: Sim) => heldPoint(stateOf(sim).meeting, wanted(sim) ?? []);

  it("is the one on the screen when someone only moved", () => {
    const sim = answered();
    sim.send("a", { t: "position", ...TEL_AVIV, lat: TEL_AVIV.lat + 0.01 });
    expect(held(sim)).toEqual(found());
  });

  it("is none the first time, or when the stand-in is on the screen", () => {
    expect(held(placed())).toBeNull();
    const failed = answered(null);
    failed.now += LIMITS.searchRetryMs;
    expect(wanted(failed)).not.toBeNull();
    expect(held(failed)).toBeNull();
  });

  it("is none after a mode change, a join or a leave", () => {
    const mode = answered();
    mode.send("b", { t: "mode", mode: "walking" });
    expect(held(mode)).toBeNull();

    const joined = answered();
    joined.open("c");
    joined.send("c", { t: "join", token: token(3), name: "Omer" });
    joined.send("c", { t: "position", ...TEL_AVIV });
    expect(held(joined)).toBeNull();

    // Three were placed and answered for, then one left.
    const origins = wanted(joined) ?? [];
    const three = {
      ...(found() as MeetingPoint),
      times: origins.map(({ id, mode: by }) => ({
        memberId: id,
        mode: by,
        seconds: 600,
      })),
    };
    joined.apply({ kind: "answer", origins, meeting: three });
    joined.send("c", { t: "leave" });
    expect(wanted(joined)).toHaveLength(2);
    expect(held(joined)).toBeNull();
  });
});

describe("when the service cannot say", () => {
  it("shows the middle by distance, with no times and its own label", () => {
    const { meeting } = stateOf(answered(null));
    expect(meeting).toMatchObject({
      kind: "point",
      basis: "straight-line",
      times: [],
    });
    if (meeting?.kind !== "point") throw new Error("no point");
    expect(
      Math.abs(distanceM(meeting, TEL_AVIV) - distanceM(meeting, HAIFA)),
    ).toBeLessThan(1);
  });

  it("keeps a travel-time point it already has for the same people", () => {
    const sim = answered();
    sim.send("a", { t: "position", ...TEL_AVIV, lat: TEL_AVIV.lat + 0.01 });
    const origins = wanted(sim);
    if (origins === null) throw new Error("no search wanted");
    sim.apply({ kind: "answer", origins, meeting: null });
    expect(stateOf(sim).meeting).toEqual(found());
    expect(wanted(sim)).toBeNull();
    sim.now += LIMITS.searchRetryMs;
    expect(wanted(sim)).not.toBeNull();
  });

  it("does not keep one that was for another travel mode", () => {
    const sim = answered();
    sim.send("b", { t: "mode", mode: "walking" });
    const origins = wanted(sim);
    if (origins === null) throw new Error("no search wanted");
    sim.apply({ kind: "answer", origins, meeting: null });
    expect(stateOf(sim).meeting).toMatchObject({ basis: "straight-line" });
  });
});

describe("where no meeting point may be", () => {
  /** Everywhere between two latitudes, between Dana and Noa. */
  const between = (south: number, north: number) =>
    readKeepOut({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: {},
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [30, south],
                [40, south],
                [40, north],
                [30, north],
                [30, south],
              ],
            ],
          },
        },
      ],
    });
  const NOT_YET = {
    kind: "none",
    reason: "not-yet",
    memberId: null,
    at: T0,
  };

  function ask(sim: Sim, meeting: Meeting | null): void {
    const origins = wanted(sim);
    if (origins === null) throw new Error("no search wanted");
    sim.apply({ kind: "answer", origins, meeting });
  }

  it("shows no stand-in there, and keeps asking", () => {
    const sim = placed(between(32.4, 32.5));
    ask(sim, null);
    expect(stateOf(sim).meeting).toEqual(NOT_YET);
    expect(wanted(sim)).toBeNull();
    sim.now += LIMITS.searchRetryMs;
    expect(wanted(sim)).not.toBeNull();
    ask(sim, { ...elsewhere(), at: sim.now });
    expect(stateOf(sim).meeting).toMatchObject({ basis: "free-flow" });
  });

  it("says there is none when there is no middle at all", () => {
    const sim = placed();
    // CRS: WGS84. The point on the globe right across from Haifa.
    const across = { lat: -HAIFA.lat, lng: HAIFA.lng - 180, accuracyM: 20 };
    sim.send("a", { t: "position", ...across });
    ask(sim, null);
    expect(stateOf(sim).meeting).toEqual({
      ...NOT_YET,
      reason: "no-fair-point",
    });
  });

  it("shows the stand-in when the area is somewhere else", () => {
    const sim = placed(between(32.6, 32.7));
    ask(sim, null);
    expect(stateOf(sim).meeting).toMatchObject({ basis: "straight-line" });
  });

  it("takes a service's point there for no answer", () => {
    const sim = placed(between(32.4, 32.5 - 1e-9));
    ask(sim, found());
    expect(stateOf(sim).meeting).toEqual(NOT_YET);
    const other = placed(between(32.4, 32.45));
    ask(other, elsewhere());
    expect(stateOf(other).meeting).toEqual(elsewhere());
  });

  it("forgets a stored point there once the areas cover it, and asks again", () => {
    const sim = placed();
    ask(sim, found());
    const point = found();
    if (point.kind !== "point") throw new Error("not a point");
    const { lat, lng } = point;
    sim.send("a", { t: "propose", lat, lng });
    const { seq, proposal } = stateOf(sim);
    expect(proposal?.estimate).not.toBeNull();
    sim.keepOut = between(lat - 0.01, lat + 0.01);
    sim.evict();
    expect(stateOf(sim)).toMatchObject({
      seq: seq + 1,
      meeting: null,
      proposal: null,
      destination: null,
    });
    ask(sim, null);
    expect(stateOf(sim).meeting?.kind).not.toBe("point");
  });

  it("shows no point while one of them stands outside the area, whatever the service says", () => {
    const sim = placed();
    ask(sim, found());
    sim.noPeople = between(32.9, 33);
    sim.send("b", { t: "position", ...HAIFA, lat: 32.95 });
    // The travel-time point there was goes too: nobody knows her way to it.
    ask(sim, null);
    expect(stateOf(sim).meeting).toEqual({
      kind: "none",
      reason: "outside-area",
      memberId: "m2",
      at: sim.now,
    });
    // Asking again would say the same, until she has moved.
    sim.now += LIMITS.searchRetryMs;
    expect(wanted(sim)).toBeNull();
    sim.send("b", { t: "position", ...HAIFA, lat: 32.955 });
    ask(sim, found());
    expect(stateOf(sim).meeting).toMatchObject({ reason: "outside-area" });
    sim.send("b", { t: "position", ...HAIFA });
    ask(sim, null);
    expect(stateOf(sim).meeting).toMatchObject({ basis: "straight-line" });
  });

  it("looks afresh as soon as someone steps in or out, however short the step", () => {
    const sim = placed();
    sim.noPeople = between(32.9, 33);
    sim.send("b", { t: "position", ...HAIFA, lat: 32.90001 });
    ask(sim, null);
    expect(stateOf(sim).meeting).toMatchObject({ reason: "outside-area" });
    sim.send("b", { t: "position", ...HAIFA, lat: 32.90002 });
    expect(wanted(sim)).toBeNull();
    // CRS: WGS84. About two metres to the south.
    sim.send("b", { t: "position", ...HAIFA, lat: 32.89999 });
    ask(sim, found());
    expect(stateOf(sim).meeting).toEqual(found());
    sim.send("b", { t: "position", ...HAIFA, lat: 32.90001 });
    ask(sim, found());
    expect(stateOf(sim).meeting).toMatchObject({ reason: "outside-area" });
  });

  it("forgets one that was agreed, somebody's own place included", () => {
    const point = found();
    if (point.kind !== "point") throw new Error("not a point");
    const { lat, lng } = point;
    for (const [forgotten, place] of [
      [true, { lat, lng }],
      [true, { lat: lat + 0.001, lng }],
      [false, { lat: lat + 0.02, lng }],
    ] as const) {
      const sim = placed();
      ask(sim, found());
      sim.send("a", { t: "propose", ...place });
      const proposalId = stateOf(sim).proposal?.id ?? "";
      sim.send("b", { t: "accept", proposalId });
      expect(stateOf(sim).destination).not.toBeNull();
      sim.keepOut = between(lat - 0.01, lat + 0.01);
      sim.crash();
      expect(stateOf(sim).destination === null).toBe(forgotten);
    }
  });

  it("takes no suggestion there, however late the tap", () => {
    const sim = placed();
    ask(sim, found());
    const point = found();
    if (point.kind !== "point") throw new Error("not a point");
    const { lat, lng } = point;
    sim.keepOut = between(lat - 0.01, lat + 0.01);
    sim.evict();
    const { seq } = stateOf(sim);
    sim.send("a", { t: "propose", lat, lng });
    expect(sim.last("a")).toEqual({ t: "error", code: "stale-proposal" });
    expect(stateOf(sim)).toMatchObject({ seq, proposal: null });
    sim.send("a", { t: "propose", lat: lat + 0.02, lng });
    expect(stateOf(sim).proposal).not.toBeNull();
  });
});

describe("the point stays, or goes, with the people", () => {
  it("stays when someone's connection drops", () => {
    const sim = answered();
    sim.close("b");
    expect(stateOf(sim).meeting).toEqual(found());
  });

  it("keeps only where people are once a place is agreed, not where they were", () => {
    const sim = answered();
    sim.send("a", { t: "propose", lat: 32.44, lng: 34.91 });
    const proposalId = stateOf(sim).proposal?.id ?? "";
    sim.send("b", { t: "accept", proposalId });
    sim.send("a", { t: "position", lat: 32.2, lng: 34.85, accuracyM: 9 });
    expect(JSON.stringify(sim.persisted)).not.toContain(String(TEL_AVIV.lat));
    sim.send("a", { t: "unlock" });
    expect(wanted(sim)).toHaveLength(2);
  });

  it("leaves nothing behind of someone's place, also after a place is agreed", () => {
    for (const goodbye of ["leave", "stopSharing"] as const) {
      const sim = placed();
      sim.open("c");
      sim.send("c", { t: "join", token: token(3), name: "Omer" });
      const place = { lat: 31.25181, lng: 34.79131, accuracyM: 5 };
      sim.send("c", { t: "position", ...place });
      const origins = wanted(sim);
      if (origins === null) throw new Error("no search wanted");
      sim.apply({ kind: "answer", origins, meeting: null });
      sim.send("a", { t: "propose", lat: 32.44, lng: 34.91 });
      const proposalId = stateOf(sim).proposal?.id ?? "";
      sim.send("b", { t: "accept", proposalId });
      expect(stateOf(sim).destination).not.toBeNull();
      expect(JSON.stringify(sim.persisted)).toContain(String(place.lat));
      sim.send("c", { t: goodbye });
      expect(JSON.stringify(sim.persisted)).not.toContain(String(place.lat));
    }
  });

  it("goes when one of two leaves or stops sharing", () => {
    const left = answered();
    left.send("b", { t: "leave" });
    expect(stateOf(left).meeting).toBeNull();

    const stopped = answered();
    stopped.send("b", { t: "stopSharing" });
    expect(stateOf(stopped).meeting).toBeNull();
  });
});

describe("a pending proposal", () => {
  function proposed(): { sim: Sim; proposalId: string } {
    const sim = answered();
    sim.send("a", { t: "propose", lat: 32.44, lng: 34.91 });
    return { sim, proposalId: stateOf(sim).proposal?.id ?? "" };
  }

  it("can be withdrawn by the one who made it, or turned down", () => {
    for (const conn of ["a", "b"]) {
      const { sim, proposalId } = proposed();
      sim.send(conn, { t: "withdraw", proposalId });
      expect(stateOf(sim).proposal).toBeNull();
      expect(stateOf(sim).destination).toBeNull();
    }
  });

  it("is not withdrawn by a message about an older one", () => {
    const { sim } = proposed();
    sim.send("b", { t: "withdraw", proposalId: "p1" });
    expect(sim.inbox.get("b")?.at(-1)).toEqual({
      t: "error",
      code: "stale-proposal",
    });
    expect(stateOf(sim).proposal).not.toBeNull();
  });

  it("carries the minutes of its own place into the agreement", () => {
    const { sim, proposalId } = proposed();
    const { basis, times } = found() as MeetingPoint;
    expect(stateOf(sim).proposal?.estimate).toEqual({ basis, times });
    sim.send("b", { t: "accept", proposalId });
    expect(stateOf(sim).destination?.estimate).toEqual({ basis, times });
  });

  it("carries no minutes when the point moved just before the tap", () => {
    const sim = answered();
    const origins = stateOf(sim).asked?.origins ?? [];
    sim.apply({ kind: "answer", origins, meeting: elsewhere() });
    sim.send("a", { t: "propose", lat: 32.44, lng: 34.91 });
    expect(stateOf(sim).proposal).toMatchObject({ lat: 32.44, estimate: null });
  });

  it("goes when anyone's travel mode changes", () => {
    const { sim } = proposed();
    sim.send("b", { t: "mode", mode: "walking" });
    expect(stateOf(sim).proposal).toBeNull();
  });

  it("goes with the member who made it, and stays when another leaves", () => {
    const one = proposed().sim;
    one.send("a", { t: "leave" });
    expect(stateOf(one).proposal).toBeNull();

    const other = proposed().sim;
    other.send("b", { t: "leave" });
    expect(stateOf(other).proposal).not.toBeNull();
  });
});
