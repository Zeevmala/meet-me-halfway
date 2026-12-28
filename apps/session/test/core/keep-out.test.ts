import { describe, expect, it } from "vitest";
import file from "../../../fair-point/fair_point/keep_out.geojson?raw";
import noRoutesFile from "../../../fair-point/fair_point/no_routes.geojson?raw";
import meetingArea from "../../../fair-point/fair_point/meeting_area.geojson?raw";
import peopleArea from "../../../fair-point/fair_point/people_area.geojson?raw";
import onTheLine from "../../../fair-point/tests/fixtures/meeting_area.json";
import { sphericalMiddle } from "../../src/core/geo";
import { isKeptOut, readCovered, readKeepOut } from "../../src/core/keep-out";

type Ring = readonly (readonly [number, number])[];

const square = (from: number, to: number): Ring => [
  [from, from],
  [to, from],
  [to, to],
  [from, to],
  [from, from],
];

const collection = (...geometries: unknown[]) => ({
  type: "FeatureCollection",
  features: geometries.map((geometry) => ({
    type: "Feature",
    properties: { name: "test" },
    geometry,
  })),
});

describe("isKeptOut", () => {
  const keepOut = readKeepOut(
    collection(
      { type: "Polygon", coordinates: [square(0, 10), square(4, 6)] },
      {
        type: "MultiPolygon",
        coordinates: [[square(20, 21)], [square(30, 31)]],
      },
    ),
  );

  it.each([
    ["inside", 2, 2, true],
    ["level with a corner of the hole, inside", 6, 1, true],
    ["level with a corner of the hole, outside", 6, 11, false],
    ["in the hole", 5, 5, false],
    ["beside it", 5, 10.001, false],
    ["above it", 10.001, 5, false],
    ["in the second area's first part", 20.5, 20.5, true],
    ["in the second area's second part", 30.5, 30.5, true],
    ["between the parts", 25, 25, false],
  ])("%s", (_name, lat, lng, kept) => {
    expect(isKeptOut(keepOut, { lat, lng })).toBe(kept);
  });

  it("reads longitude first", () => {
    const wide = [
      [
        [0, 0],
        [50, 0],
        [50, 1],
        [0, 1],
        [0, 0],
      ],
    ];
    const strip = readKeepOut(
      collection({ type: "Polygon", coordinates: wide }),
    );
    expect(isKeptOut(strip, { lat: 0.5, lng: 40 })).toBe(true);
    expect(isKeptOut(strip, { lat: 40, lng: 0.5 })).toBe(false);
  });
});

describe("readKeepOut", () => {
  it.each([
    ["nothing", null],
    ["no areas", collection()],
    ["a missing geometry", collection(null)],
    ["a line", collection({ type: "LineString", coordinates: square(0, 1) })],
    ["no polygons", collection({ type: "MultiPolygon", coordinates: [] })],
    ["no rings", collection({ type: "Polygon", coordinates: [] })],
    [
      "an open ring",
      collection({ type: "Polygon", coordinates: [square(0, 1).slice(0, 4)] }),
    ],
    [
      "a position that is not in degrees",
      collection({ type: "Polygon", coordinates: [square(0, 200)] }),
    ],
    [
      "one good area and one bad",
      collection(
        { type: "Polygon", coordinates: [square(0, 1)] },
        { type: "Point", coordinates: [0, 0] },
      ),
    ],
  ])("refuses %s", (_name, value) => {
    expect(() => readKeepOut(value)).toThrow("keep-out areas");
  });
});

/** The places come with the file, by its name, so another line brings its own. */
describe("the areas in force", () => {
  it("hold the places on their line, and none just beyond it", async () => {
    const areas = JSON.parse(file) as {
      features: { properties: { name: string } }[];
    };
    const keepOut = readKeepOut(areas);
    const names = areas.features.map(({ properties }) => properties.name);
    const { default: places } = (await import(
      `../../../fair-point/tests/fixtures/keep_out_${names.join("+")}.json`
    )) as {
      default: { inside: [number, number][]; outside: [number, number][] };
    };
    const kept = ([lng, lat]: [number, number]) =>
      isKeptOut(keepOut, { lat, lng });
    expect(places.inside.length).toBeGreaterThan(0);
    expect(places.outside.length).toBeGreaterThan(0);
    expect(places.inside.filter((place) => !kept(place))).toEqual([]);
    expect(places.outside.filter(kept)).toEqual([]);
  });
});

describe("inside one file's areas and outside another's", () => {
  const covered = readCovered(
    collection({ type: "Polygon", coordinates: [square(0, 10), square(4, 6)] }),
    collection({ type: "Polygon", coordinates: [square(8, 12)] }),
  );

  it.each([
    ["in the one, not in the other", 2, 2, false],
    ["in both", 9, 9, true],
    ["in the other only", 11, 11, true],
    ["in neither", 20, 20, true],
    ["in a hole, as a lake is", 5, 5, true],
  ])("%s", (_name, lat, lng, kept) => {
    expect(isKeptOut(covered, { lat, lng })).toBe(kept);
  });

  it("needs both files", () => {
    const good = collection({ type: "Polygon", coordinates: [square(0, 1)] });
    for (const bad of [null, {}, collection()]) {
      expect(() => readCovered(bad, good)).toThrow("keep-out areas");
      expect(() => readCovered(good, bad)).toThrow("keep-out areas");
    }
  });
});

describe("where a point may be", () => {
  const points = readCovered(JSON.parse(meetingArea), JSON.parse(file));

  it("is up to the coast and the border, and no farther", () => {
    const outline = readKeepOut(JSON.parse(meetingArea));
    const isIn = ([lng, lat]: number[]) =>
      isKeptOut(outline, { lat: lat ?? NaN, lng: lng ?? NaN });
    expect(onTheLine.inside.length).toBeGreaterThan(0);
    expect(onTheLine.outside.length).toBeGreaterThan(0);
    expect(onTheLine.inside.filter((place) => !isIn(place))).toEqual([]);
    expect(onTheLine.outside.filter(isIn)).toEqual([]);
  });

  // CRS: WGS84. City centres, far from any line.
  it.each([
    ["Tel Aviv", 32.0853, 34.7818, false],
    ["Jerusalem", 31.7683, 35.2137, false],
    ["Eilat", 29.5577, 34.9519, false],
    ["Metula", 33.2797, 35.5783, false],
    ["the sea off Hadera", 32.45, 34.8, true],
    ["the middle of the Kinneret", 32.82, 35.59, true],
    ["Ramallah", 31.9038, 35.2034, true],
    ["Gaza City", 31.5017, 34.4668, true],
    ["Tyre", 33.2705, 35.2038, true],
    ["Amman", 31.9539, 35.9106, true],
    ["Aqaba", 29.5321, 35.0063, true],
  ])("%s", (_name, lat, lng, kept) => {
    expect(isKeptOut(points, { lat, lng })).toBe(kept);
  });

  it.each([
    ["at sea", [32.794, 34.9896], [31.8044, 34.6553]],
    ["in Lebanon", [33.2797, 35.5783], [33.0752, 35.1089]],
  ] as const)(
    "is not the middle by distance when that is %s",
    (_name, a, b) => {
      const middle = sphericalMiddle([
        { lat: a[0], lng: a[1] },
        { lat: b[0], lng: b[1] },
      ]);
      expect(middle && isKeptOut(points, middle)).toBe(true);
    },
  );
});

describe("where people may stand", () => {
  const people = readCovered(JSON.parse(peopleArea), JSON.parse(noRoutesFile));

  it.each([
    ["Haifa", 32.794, 34.9896, false],
    ["a boat on the Kinneret", 32.82, 35.59, false],
    ["the waterline in Tel Aviv", 32.0805, 34.7655, false],
    ["Ramallah", 31.9038, 35.2034, false],
    ["Gaza City", 31.5017, 34.4668, true],
    ["Amman", 31.9539, 35.9106, true],
    ["London", 51.5074, -0.1278, true],
  ])("%s", (_name, lat, lng, kept) => {
    expect(isKeptOut(people, { lat, lng })).toBe(kept);
  });
});

describe("where no route may go", () => {
  const noRoutes = readKeepOut(JSON.parse(noRoutesFile));

  // CRS: WGS84. City centres, far from any line.
  it.each([
    ["Gaza City", 31.5017, 34.4668, true],
    ["Rafah", 31.2969, 34.2436, true],
    ["Sderot", 31.525, 34.5969, false],
    ["Ashkelon", 31.6688, 34.5743, false],
    ["Jerusalem", 31.7683, 35.2137, false],
    ["Ramallah", 31.9038, 35.2034, false],
  ])("%s", (_name, lat, lng, kept) => {
    expect(isKeptOut(noRoutes, { lat, lng })).toBe(kept);
  });
});
