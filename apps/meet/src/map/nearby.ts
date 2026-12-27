/**
 * What a place is called: the town, village or part of a city it is in or
 * near, out of the same tiles the map is drawn from. No search service is
 * asked, so nobody new learns where people meet.
 *
 * Both phones read the same tiles at the same zoom, whatever their maps show,
 * and so say the same name.
 *
 * CRS: WGS84 (EPSG:4326) degrees in, Web Mercator tiles read.
 */
import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { BASEMAP } from "./basemap";

export interface LatLng {
  readonly lat: number;
  readonly lng: number;
}

interface TileAt {
  readonly z: number;
  readonly x: number;
  readonly y: number;
}

/** The first zoom with the parts of a city in it, in the OpenMapTiles schema. */
const ZOOM = 11;
/** Places further than this are not "near", and are not looked for in the next tile. */
const NEAR_M = 6000;

/**
 * How far from its middle a place of each class reaches, roughly. The one that
 * is nearest for its size gives the name: 2 km from the middle of a city is in
 * it, 2 km from the middle of a village is not.
 */
const REACH_M: Readonly<Record<string, number>> = {
  city: 5000,
  town: 3000,
  suburb: 2000,
  village: 1500,
  hamlet: 700,
};

const METRES_PER_DEGREE = 111_195;

/** Good to well under a percent over the few kilometres it is used for. */
function distanceM(a: LatLng, b: LatLng): number {
  const east =
    (b.lng - a.lng) * Math.cos(((a.lat + b.lat) / 2) * (Math.PI / 180));
  return Math.hypot(b.lat - a.lat, east) * METRES_PER_DEGREE;
}

/** The tile a place is in, and the next one where the place is close to its edge. */
export function tilesAround({ lat, lng }: LatLng): TileAt[] {
  const side = 2 ** ZOOM;
  const rad = (lat * Math.PI) / 180;
  const x = ((lng + 180) / 360) * side;
  const y = ((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * side;
  const tileM = (360 / side) * METRES_PER_DEGREE * Math.cos(rad);
  const reach = NEAR_M / tileM;
  const tiles: TileAt[] = [];
  for (let ty = Math.floor(y - reach); ty <= Math.floor(y + reach); ty++) {
    if (ty < 0 || ty >= side) continue;
    for (let tx = Math.floor(x - reach); tx <= Math.floor(x + reach); tx++) {
      // Spatial edge case: the row of tiles closes on itself at 180 degrees.
      tiles.push({ z: ZOOM, x: (tx + side) % side, y: ty });
    }
  }
  return tiles;
}

interface Named extends LatLng {
  readonly name: string;
  readonly reach: number;
  readonly isPart: boolean;
}

/** The places in a tile that have a name in Latin letters, as the map shows them. */
export function placesIn(data: ArrayBuffer, { z, x, y }: TileAt): Named[] {
  const layer = new VectorTile(new PbfReader(data)).layers.place;
  if (layer === undefined) return [];
  const places: Named[] = [];
  for (let i = 0; i < layer.length; i++) {
    const feature = layer.feature(i);
    const { properties } = feature;
    const kind = String(properties.class);
    const reach = REACH_M[kind];
    const local = properties.name;
    const name =
      properties["name:en"] ??
      (properties["name:latin"] === local ? local : undefined);
    if (reach === undefined || typeof name !== "string" || name === "") {
      continue;
    }
    const { geometry } = feature.toGeoJSON(x, y, z);
    if (geometry.type !== "Point") continue;
    const [lng = 0, lat = 0] = geometry.coordinates;
    places.push({ name, lat, lng, reach, isPart: kind === "suburb" });
  }
  return places;
}

/** "Hadera", or "Lev HaIr, Tel Aviv" for a part of a city. Null when nothing is near. */
export function nameOf(place: LatLng, places: readonly Named[]): string | null {
  const near = places
    .map((named) => ({ ...named, away: distanceM(place, named) }))
    .filter(({ away }) => away <= NEAR_M)
    .sort((a, b) => a.away / a.reach - b.away / b.reach);
  const [first] = near;
  if (first === undefined) return null;
  const whole = first.isPart ? near.find(({ isPart }) => !isPart) : undefined;
  return whole === undefined ? first.name : `${first.name}, ${whole.name}`;
}

let template: Promise<string> | null = null;

async function address(): Promise<string> {
  const response = await fetch(BASEMAP.url ?? "");
  if (!response.ok) throw new Error(`tiles: ${response.status}`);
  const { tiles } = (await response.json()) as { tiles: string[] };
  return tiles[0] ?? "";
}

/** The name of where a place is, or null when it has none or it can't be found out now. */
export async function nearby(place: LatLng): Promise<string | null> {
  try {
    template ??= address();
    const pattern = await template;
    const found = await Promise.all(
      tilesAround(place).map(async (tile) => {
        const url = pattern
          .replace("{z}", String(tile.z))
          .replace("{x}", String(tile.x))
          .replace("{y}", String(tile.y));
        const response = await fetch(url);
        if (!response.ok) return [];
        return placesIn(await response.arrayBuffer(), tile);
      }),
    );
    return nameOf(place, found.flat());
  } catch {
    // The next point asks again.
    template = null;
    return null;
  }
}
