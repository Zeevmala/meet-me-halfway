/**
 * A small hand-drawn basemap for tests, in the OpenMapTiles schema, answered
 * in place of the real tile server. The tests then need no network and make
 * no automated requests to it. The shapes are rough: this is not map data.
 *
 * CRS: WGS84 (EPSG:4326), [lng, lat].
 */
import { GeoJSONVT } from "@maplibre/geojson-vt";
import { fromGeojsonVt } from "@maplibre/vt-pbf";
import type { BrowserContext } from "@playwright/test";
import type { Feature, Geometry, Position } from "geojson";

const COAST: Position[] = [
  [34.22, 31.32],
  [34.47, 31.6],
  [34.55, 31.68],
  [34.63, 31.81],
  [34.74, 32.02],
  [34.765, 32.085],
  [34.8, 32.17],
  [34.85, 32.33],
  [34.875, 32.45],
  [34.89, 32.5],
  [34.93, 32.7],
  [34.955, 32.83],
  [35.0, 32.822],
  [35.06, 32.87],
  [35.07, 32.92],
  [35.1, 33.09],
  [35.2, 33.3],
];

function feature(
  geometry: Geometry,
  properties: Record<string, string | number>,
): Feature {
  return { type: "Feature", geometry, properties };
}

const road = (kind: string, coordinates: Position[], name?: string) =>
  feature(
    { type: "LineString", coordinates },
    { class: kind, ...(name === undefined ? {} : { name, "name:en": name }) },
  );

const place = (kind: string, name: string, at: Position, rank: number) =>
  feature(
    { type: "Point", coordinates: at },
    { class: kind, name, "name:en": name, rank },
  );

/** Streets around a centre, so that a close view is not empty. */
function streets([lng, lat]: [number, number]): Feature[] {
  const lines: Feature[] = [];
  for (let i = -6; i <= 6; i++) {
    const kind = i % 3 === 0 ? "secondary" : "minor";
    const step = i * 0.0045;
    lines.push(
      road(kind, [
        [lng - 0.03, lat + step - 0.004],
        [lng + 0.03, lat + step + 0.004],
      ]),
      road(kind, [
        [lng + step - 0.004, lat - 0.03],
        [lng + step + 0.004, lat + 0.03],
      ]),
    );
  }
  return lines;
}

const roads: Feature[] = [
  road(
    "motorway",
    [
      [34.79, 32.03],
      [34.795, 32.09],
      [34.83, 32.17],
      [34.87, 32.33],
      [34.895, 32.45],
      [34.94, 32.62],
      [34.96, 32.78],
    ],
    "Coastal Highway",
  ),
  road(
    "motorway",
    [
      [34.86, 31.75],
      [34.95, 32.05],
      [34.98, 32.3],
      [35.0, 32.5],
      [35.08, 32.62],
    ],
    "Highway 6",
  ),
  road("trunk", [
    [34.79, 32.05],
    [34.9, 31.9],
    [35.18, 31.79],
  ]),
  road("primary", [
    [34.85, 32.33],
    [35.0, 32.31],
    [35.29, 32.6],
  ]),
  road("primary", [
    [34.88, 32.44],
    [35.0, 32.47],
    [35.29, 32.6],
  ]),
  ...streets([34.7818, 32.0853]),
  ...streets([34.9101, 32.4412]),
  ...streets([34.9896, 32.794]),
];

const LAYERS: Record<string, Feature[]> = {
  water: [
    feature(
      {
        type: "Polygon",
        coordinates: [[...COAST, [33, 33.3], [33, 31.32], [34.22, 31.32]]],
      },
      { class: "ocean" },
    ),
  ],
  transportation: roads,
  transportation_name: roads.filter(({ properties }) => properties?.name),
  place: [
    place("city", "Tel Aviv-Yafo", [34.7818, 32.0853], 3),
    place("city", "Haifa", [34.9896, 32.794], 4),
    place("city", "Jerusalem", [35.2137, 31.7683], 2),
    place("town", "Netanya", [34.857, 32.33], 7),
    place("town", "Hadera", [34.92, 32.434], 8),
  ],
  water_name: [place("sea", "Mediterranean Sea", [34.3, 32.4], 1)],
};

const MAX_ZOOM = 14;
const indexes = Object.entries(LAYERS).map(
  ([name, features]) =>
    [
      name,
      new GeoJSONVT(
        { type: "FeatureCollection", features },
        { maxZoom: MAX_ZOOM, buffer: 64, extent: 4096 },
      ),
    ] as const,
);

function tile(z: number, x: number, y: number): Buffer {
  const layers: Record<string, unknown> = {};
  for (const [name, index] of indexes) {
    const part = index.getTile(z, x, y);
    if (part) layers[name] = part;
  }
  return Buffer.from(
    fromGeojsonVt(layers as Parameters<typeof fromGeojsonVt>[0], {
      version: 2,
      extent: 4096,
    }),
  );
}

/** Answer everything the page asks the tile server for from the drawing above. */
export async function useFixtureMap(context: BrowserContext): Promise<void> {
  const headers = { "access-control-allow-origin": "*" };
  await context.route("https://tiles.openfreemap.org/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const match = /^\/fixture\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(pathname);
    if (pathname === "/planet") {
      await route.fulfill({
        headers,
        json: {
          tilejson: "3.0.0",
          tiles: ["https://tiles.openfreemap.org/fixture/{z}/{x}/{y}.pbf"],
          minzoom: 0,
          maxzoom: MAX_ZOOM,
        },
      });
    } else if (match !== null) {
      const [z = 0, x = 0, y = 0] = match.slice(1).map(Number);
      await route.fulfill({
        headers,
        contentType: "application/x-protobuf",
        body: tile(z, x, y),
      });
    } else {
      await route.abort();
    }
  });
}
