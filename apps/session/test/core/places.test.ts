import { describe, expect, it } from "vitest";
import { readKeepOut, type KeepOut } from "../../src/core/keep-out";
import { searchWanted } from "../../src/core/meeting";
import { placesWanted } from "../../src/core/places";
import { restore, snapshotOf } from "../../src/core/session";
import {
  LIMITS,
  type MeetingPoint,
  type NearbyPlace,
  type SessionState,
} from "../../src/core/types";
import { Sim, T0, token } from "./sim";

const TEL_AVIV = { lat: 32.0853, lng: 34.7818, accuracyM: 12 };
const HAIFA = { lat: 32.794, lng: 34.9896, accuracyM: 20 };
const POINT = { lat: 32.44, lng: 34.91 };

function point(seconds = 2400, at = POINT): MeetingPoint {
  return {
    kind: "point",
    ...at,
    basis: "free-flow",
    times: [
      { memberId: "m1", mode: "driving", seconds },
      { memberId: "m2", mode: "driving", seconds: seconds + 60 },
    ],
    at: T0,
  };
}

function place(id: string, lat = 32.441): NearbyPlace {
  return {
    id,
    kind: "cafe",
    name: "Café Nahat",
    localName: "קפה נחת",
    lat,
    lng: 34.911,
    stop: { lat: lat + 0.0002, lng: 34.9112 },
    mapsQuery: "קפה נחת, חדרה",
    costs: [
      { memberId: "m1", extraSeconds: 120 },
      { memberId: "m2", extraSeconds: -30 },
    ],
  };
}

function stateOf(sim: Sim): SessionState {
  const { state } = sim.runtime;
  if (state === null) throw new Error("no session");
  return state;
}

const wanted = (sim: Sim) => placesWanted(stateOf(sim), sim.now);
const shown = (sim: Sim) => snapshotOf(sim.runtime, sim.now)?.places;

function answer(sim: Sim, meeting: MeetingPoint | null): void {
  const origins = searchWanted(stateOf(sim), sim.now);
  if (origins === null) throw new Error("no search wanted");
  sim.apply({ kind: "answer", origins, meeting });
}

/** Dana in Tel Aviv and Noa in Haifa, with a point and nothing asked beside it. */
function withPoint(meeting: MeetingPoint | null = point()): Sim {
  const sim = new Sim();
  sim.open("a");
  sim.open("b");
  sim.send("a", { t: "join", token: token(1), name: "Dana" });
  sim.send("b", { t: "join", token: token(2), name: "Noa" });
  sim.send("a", { t: "position", ...TEL_AVIV });
  sim.send("b", { t: "position", ...HAIFA });
  answer(sim, meeting);
  return sim;
}

function tell(sim: Sim, list: readonly NearbyPlace[] | null): void {
  const question = wanted(sim);
  if (question === null) throw new Error("no places wanted");
  sim.apply({ kind: "places", ...question, list });
}

function withPlaces(list: readonly NearbyPlace[] = [place("osm:n1")]): Sim {
  const sim = withPoint();
  tell(sim, list);
  return sim;
}

describe("when places are wanted", () => {
  it("is once for each travel-time point, an empty list included", () => {
    const sim = withPoint();
    expect(wanted(sim)?.point).toMatchObject(POINT);
    tell(sim, []);
    expect(wanted(sim)).toBeNull();
    sim.now += LIMITS.searchRetryMs;
    expect(wanted(sim)).toBeNull();
  });

  it("is never for the middle by distance", () => {
    expect(wanted(withPoint(null))).toBeNull();
  });

  it("is not while someone is asked, nor once a place is agreed", () => {
    const sim = withPoint();
    sim.send("a", { t: "propose", ...POINT });
    expect(wanted(sim)).toBeNull();
    sim.send("b", {
      t: "accept",
      proposalId: stateOf(sim).proposal?.id ?? "",
    });
    expect(wanted(sim)).toBeNull();
  });

  it("is again a while after a failure, which shows as no places", () => {
    const sim = withPoint();
    tell(sim, null);
    expect(shown(sim)).toEqual([]);
    expect(wanted(sim)).toBeNull();
    sim.now += LIMITS.searchRetryMs;
    tell(sim, [place("osm:n1")]);
    expect(shown(sim)).toHaveLength(1);
  });
});

describe("the list", () => {
  it("never moves the point", () => {
    const sim = withPoint();
    const before = stateOf(sim).meeting;
    tell(sim, [place("osm:n1")]);
    expect(stateOf(sim).meeting).toEqual(before);
  });

  it("stays while the point does, and goes with it", () => {
    const sim = withPlaces();
    sim.send("a", { t: "position", ...TEL_AVIV, lat: TEL_AVIV.lat + 0.01 });
    answer(sim, point(2300));
    expect(shown(sim)).toHaveLength(1);
    expect(wanted(sim)).toBeNull();

    sim.send("a", { t: "position", ...TEL_AVIV, lat: TEL_AVIV.lat + 0.02 });
    answer(sim, point(2200, { lat: 32.45, lng: 34.92 }));
    expect(shown(sim)).toEqual([]);
    expect(wanted(sim)).not.toBeNull();
  });

  it("goes when someone travels another way, leaves, or a place is agreed", () => {
    const changes: ((sim: Sim) => void)[] = [
      (sim) => sim.send("b", { t: "mode", mode: "walking" }),
      (sim) => sim.send("b", { t: "leave" }),
      (sim) => {
        sim.send("a", { t: "propose", ...POINT });
        const proposalId = stateOf(sim).proposal?.id ?? "";
        sim.send("b", { t: "accept", proposalId });
      },
    ];
    for (const change of changes) {
      const sim = withPlaces();
      change(sim);
      expect(shown(sim)).toEqual([]);
    }
  });

  it("is dropped when it comes for an earlier point", () => {
    const sim = withPoint();
    const late = wanted(sim);
    if (late === null) throw new Error("no places wanted");
    sim.send("a", { t: "position", ...TEL_AVIV, lat: TEL_AVIV.lat + 0.02 });
    answer(sim, point(2200, { lat: 32.45, lng: 34.92 }));
    const { seq } = stateOf(sim);
    sim.apply({ kind: "places", ...late, list: [place("osm:n1")] });
    expect(stateOf(sim)).toMatchObject({ seq, places: null });
  });
});

it("is empty in a session stored before there were places", () => {
  const { places: _none, ...old } = stateOf(withPoint());
  const sim = withPoint();
  sim.runtime = restore(
    old as SessionState,
    [
      { conn: "a", memberId: "m1" },
      { conn: "b", memberId: "m2" },
    ],
    sim.keepOut,
  );
  sim.send("a", { t: "position", ...TEL_AVIV });
  expect(shown(sim)).toEqual([]);
  expect(wanted(sim)).not.toBeNull();
});

describe("where no meeting point may be", () => {
  // CRS: WGS84. A strip along one parallel, over the whole country.
  const strip = (south: number, north: number): KeepOut =>
    readKeepOut({
      features: [
        {
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [34, south],
                [36, south],
                [36, north],
                [34, north],
                [34, south],
              ],
            ],
          },
        },
      ],
    });
  // One has its door in the strip, one only the street in front of it.
  const shut = strip(32.45, 32.46);
  const [door, street] = [place("door", 32.4501), place("street", 32.4499)];

  it("no place is listed, by its door or by its street", () => {
    const sim = withPoint();
    sim.keepOut = shut;
    tell(sim, [place("fine"), door, street]);
    expect(shown(sim)?.map(({ id }) => id)).toEqual(["fine"]);
  });

  it("a stored list with such a place is forgotten and asked for again", () => {
    const sim = withPlaces([place("fine"), street]);
    const { seq } = stateOf(sim);
    sim.keepOut = shut;
    sim.evict();
    expect(stateOf(sim)).toMatchObject({ seq: seq + 1, places: null });
    expect(stateOf(sim).meeting).toMatchObject(POINT);
    expect(wanted(sim)).not.toBeNull();
  });

  it("such a place that was suggested is forgotten, and the point stays", () => {
    const sim = withPlaces([street]);
    const { id: placeId, lat, lng } = street;
    sim.send("a", { t: "propose", lat, lng, placeId });
    expect(stateOf(sim).proposal?.venue).not.toBeNull();
    sim.keepOut = shut;
    sim.evict();
    expect(stateOf(sim).proposal).toBeNull();
    expect(stateOf(sim).meeting).toMatchObject(POINT);
  });
});

describe("suggesting a listed place", () => {
  const { id: placeId, lat, lng, stop } = place("osm:n1");

  it("tells the other person what it is and what it costs them, from their time now", () => {
    const sim = withPlaces();
    sim.send("a", { t: "position", ...TEL_AVIV, lat: TEL_AVIV.lat + 0.01 });
    answer(sim, point(2300));
    sim.send("a", { t: "propose", lat, lng, placeId });
    expect(stateOf(sim).proposal).toMatchObject({
      lat,
      lng,
      venue: { kind: "cafe", name: "Café Nahat", stop },
      estimate: {
        basis: "free-flow",
        times: [{ seconds: 2420 }, { seconds: 2330 }],
      },
    });
  });

  it("carries the street stop into the agreement, after the list is gone", () => {
    const sim = withPlaces();
    sim.send("a", { t: "propose", lat, lng, placeId });
    const proposalId = stateOf(sim).proposal?.id ?? "";
    sim.send("b", { t: "accept", proposalId });
    expect(stateOf(sim).destination).toMatchObject({
      lat,
      lng,
      venue: { name: "Café Nahat", stop },
    });
  });

  it("is refused when the list no longer has it", () => {
    const sim = withPlaces();
    const { seq } = stateOf(sim);
    for (const message of [
      { lat, lng, placeId: "osm:n2" },
      { lat: lat + 0.001, lng, placeId },
      { ...POINT, placeId },
    ]) {
      sim.send("a", { t: "propose", ...message });
      expect(sim.last("a")).toEqual({ t: "error", code: "stale-proposal" });
    }
    expect(stateOf(sim)).toMatchObject({ seq, proposal: null });
  });

  it("is a bare place on the map without an id", () => {
    const sim = withPlaces();
    sim.send("a", { t: "propose", lat, lng });
    expect(stateOf(sim).proposal).toMatchObject({
      venue: null,
      estimate: null,
    });
  });
});
