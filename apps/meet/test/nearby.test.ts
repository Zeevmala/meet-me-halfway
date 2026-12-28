import { GeoJSONVT } from "@maplibre/geojson-vt";
import { fromGeojsonVt } from "@maplibre/vt-pbf";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nearby, nameOf, placesIn, tilesAround } from "../src/map/nearby";

type Tags = Record<string, string | number>;

const place = (kind: string, lng: number, lat: number, names: Tags) => ({
  type: "Feature" as const,
  properties: { class: kind, ...names },
  geometry: { type: "Point" as const, coordinates: [lng, lat] },
});
const english = (
  kind: string,
  name: string,
  lng: number,
  lat: number,
  rank = 14,
) => place(kind, lng, lat, { name, "name:en": name, "name:latin": name, rank });

// CRS: WGS84, [lng, lat]. About where these are.
const PLACES = [
  english("city", "Tel Aviv", 34.7818, 32.0853, 4),
  english("city", "Givatayim", 34.81, 32.07),
  english("suburb", "Givat Olga", 34.882, 32.441),
  // CRS: a tile of zoom 11 ends at 34.8047 degrees east.
  english("city", "Edge", 34.806, 31.0),
  english("suburb", "West of Edge", 34.795, 31.0),
  english("suburb", "Lev HaIr", 34.773, 32.066),
  english("suburb", "Montefiore", 34.787, 32.068),
  english("quarter", "Bavli", 34.795, 32.095),
  english("city", "Bat Yam", 34.75, 32.023),
  english("suburb", "Jaffa", 34.752, 32.05),
  english("town", "Hadera", 34.92, 32.434),
  english("village", "Caesarea", 34.904, 32.502),
  place("village", 34.95, 32.6, {
    name: "כפר",
    "name:latin": "kpr",
  }),
  place("village", 34.99, 32.6, { name: "Kfar", "name:latin": "Kfar" }),
];

const index = new GeoJSONVT(
  { type: "FeatureCollection", features: PLACES },
  { maxZoom: 14, buffer: 64, extent: 4096 },
);

function tile(z: number, x: number, y: number): Uint8Array<ArrayBuffer> {
  const part = index.getTile(z, x, y);
  const layers = (part ? { place: part } : {}) as Parameters<
    typeof fromGeojsonVt
  >[0];
  return new Uint8Array(fromGeojsonVt(layers, { version: 2, extent: 4096 }));
}

const named = (lat: number, lng: number): Promise<string | null> =>
  nameOf({ lat, lng }, (at) =>
    Promise.resolve(
      placesIn(tile(at.z, at.x, at.y).buffer, at).filter(
        // As in the schema: quarters are in the closest tiles only.
        ({ name }) => name !== "Bavli" || at.z === 14,
      ),
    ),
  );

describe("the name of where a place is", () => {
  it.each([
    ["a town", 32.4412, 34.9101, "Hadera"],
    ["a village nearer than the town for its size", 32.495, 34.905, "Caesarea"],
    ["a part of a city, with the city", 32.067, 34.775, "Lev HaIr, Tel Aviv"],
    [
      "a quarter, where no large part is nearer",
      32.1,
      34.79,
      "Bavli, Tel Aviv",
    ],
    ["a part alone, where two cities could have it", 32.045, 34.753, "Jaffa"],
    [
      "a part with its city, and not the next one",
      32.069,
      34.788,
      "Montefiore, Tel Aviv",
    ],
    ["a part a little outside its town", 32.44, 34.879, "Givat Olga, Hadera"],
    [
      "a part with a city that two tiles have",
      31.0,
      34.794,
      "West of Edge, Edge",
    ],
    ["a city, a kilometer from the nearest part", 32.076, 34.7765, "Tel Aviv"],
    [
      "a part, however far, where its city is in doubt",
      32.044,
      34.746,
      "Jaffa",
    ],
    ["a city away from the parts it has", 32.115, 34.782, "Tel Aviv"],
    ["a local name in Latin letters", 32.6, 34.985, "Kfar"],
    ["nowhere, out at sea", 32.4, 34.3, null],
  ])("is %s", async (_name, lat, lng, expected) => {
    expect(await named(lat, lng)).toBe(expected);
  });

  it("is never Hebrew spelled out by a machine", async () => {
    expect(await named(32.6, 34.93)).not.toBe("kpr");
  });
});

describe("the tiles it reads", () => {
  it("are the place's own, and the next one near an edge", () => {
    // CRS: tile 11/1221/... starts at 34.6289 degrees east and is 0.1758 wide.
    const middle = tilesAround({ lat: 32.1, lng: 34.6289 + 0.0879 });
    expect(new Set(middle.map(({ x }) => x))).toEqual(new Set([1221]));
    const edge = tilesAround({ lat: 32.1, lng: 34.6289 + 0.01 });
    expect(new Set(edge.map(({ x }) => x))).toEqual(new Set([1220, 1221]));
  });

  it("are one close one, inside a town", async () => {
    const read: number[] = [];
    await nameOf({ lat: 32.1, lng: 34.79 }, (at) => {
      read.push(at.z);
      return Promise.resolve(placesIn(tile(at.z, at.x, at.y).buffer, at));
    });
    expect(read.filter((z) => z === 14).length).toBeLessThanOrEqual(1);
  });

  it("go on across 180 degrees", () => {
    const xs = tilesAround({ lat: -17, lng: 179.99 }).map(({ x }) => x);
    expect(new Set(xs)).toEqual(new Set([2047, 0]));
  });
});

describe("nearby", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks the map's own tile server, and doesn't guess when it can't", async () => {
    const asked: string[] = [];
    let up = false;
    vi.stubGlobal("fetch", (url: string) => {
      asked.push(url);
      if (!up) return Promise.reject(new TypeError("offline"));
      const match = /\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(url);
      if (match === null) {
        const tiles = ["https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf"];
        return Promise.resolve(Response.json({ tiles }));
      }
      const [z = 0, x = 0, y = 0] = match.slice(1).map(Number);
      return Promise.resolve(new Response(tile(z, x, y)));
    });
    const at = { lat: 32.4412, lng: 34.9101 };
    await expect(nearby(at)).rejects.toThrow("offline");
    up = true;
    expect(await nearby(at)).toBe("Hadera");
    expect(asked.every((url) => url.startsWith("https://tiles."))).toBe(true);
  });
});
