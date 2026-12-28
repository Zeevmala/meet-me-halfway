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

interface Look {
  readonly zoom: number;
  /** Places further than this are not "near", and are not looked for in the next tile. */
  readonly within: number;
  /** Close tiles are many and large, and each says more about where people meet. */
  readonly ownTileOnly?: boolean;
}

// By what the OpenMapTiles schema has at each zoom. Towns, villages and the
// large parts of a city come first. Quarters are only in the closest tiles,
// and only matter inside a town.
const AROUND: Look = { zoom: 11, within: 6000 };
const INSIDE: Look = { zoom: 14, within: 1500, ownTileOnly: true };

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
  quarter: 900,
  neighbourhood: 700,
};
const PARTS = ["suburb", "quarter", "neighbourhood"];
/** Large enough for its name alone to say little to someone who is in it. */
const TOWN_M = 3000;
/** How much further away, for its size, another town may be and still be the one a part is in. */
const NEARLY = 1.25;

/** Ten minutes on foot. The map has one point for a part of a city, and beyond this another part may be nearer. */
const CLOSE_M = 800;

const METRES_PER_DEGREE = 111_195;

/** Good to well under a percent over the few kilometres it is used for. */
function distanceM(a: LatLng, b: LatLng): number {
  const east =
    (b.lng - a.lng) * Math.cos(((a.lat + b.lat) / 2) * (Math.PI / 180));
  return Math.hypot(b.lat - a.lat, east) * METRES_PER_DEGREE;
}

/** The tile a place is in, and the next one where the place is close to its edge. */
export function tilesAround(
  { lat, lng }: LatLng,
  { zoom, within, ownTileOnly = false }: Look = AROUND,
): TileAt[] {
  const side = 2 ** zoom;
  const rad = (lat * Math.PI) / 180;
  const x = ((lng + 180) / 360) * side;
  const y = ((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * side;
  const tileM = (360 / side) * METRES_PER_DEGREE * Math.cos(rad);
  const reach = ownTileOnly ? 0 : within / tileM;
  const tiles: TileAt[] = [];
  for (let ty = Math.floor(y - reach); ty <= Math.floor(y + reach); ty++) {
    if (ty < 0 || ty >= side) continue;
    for (let tx = Math.floor(x - reach); tx <= Math.floor(x + reach); tx++) {
      // Spatial edge case: the row of tiles closes on itself at 180 degrees.
      tiles.push({ z: zoom, x: (tx + side) % side, y: ty });
    }
  }
  return tiles;
}

interface Named extends LatLng {
  readonly name: string;
  readonly reach: number;
  /** How well known a town is: the lower, the better. */
  readonly rank: number;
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
    places.push({
      name,
      lat,
      lng,
      reach,
      rank: typeof properties.rank === "number" ? properties.rank : Infinity,
      isPart: PARTS.includes(kind),
    });
  }
  return places;
}

function nearest(
  place: LatLng,
  places: readonly Named[],
  { within }: Look,
): Named[] {
  return places
    .map((named) => ({ named, away: distanceM(place, named) }))
    .filter(({ away }) => away <= within)
    .sort((a, b) => a.away / a.named.reach - b.away / b.named.reach)
    .map(({ named }) => named);
}

/**
 * The town a part belongs to, or null where the tiles don't say. The nearest
 * for its size, unless another could be it as well and is better known: Jaffa
 * is nearer to the middle of Bat Yam, and is in Tel Aviv.
 */
function townOf(part: Named, places: readonly Named[]): Named | null {
  const towns = places
    .filter(({ isPart, reach }) => !isPart && reach >= TOWN_M)
    .map((town) => ({ town, score: distanceM(part, town) / town.reach }))
    .sort((a, b) => a.score - b.score);
  const [first] = towns;
  if (first === undefined) return null;
  const isDoubtful = towns.some(
    ({ town, score }) =>
      // Next to a tile's edge the same town is in both tiles.
      town.name !== first.town.name &&
      score <= Math.max(1, first.score * NEARLY) &&
      town.rank <= first.town.rank,
  );
  return isDoubtful ? null : first.town;
}

/**
 * "Hadera", or "Lev HaIr, Tel Aviv" for a part of a city. Null when nothing is
 * near. `read` gets the places in one tile.
 */
export async function nameOf(
  place: LatLng,
  read: (tile: TileAt) => Promise<Named[]>,
): Promise<string | null> {
  const look = async (how: Look) =>
    nearest(
      place,
      (await Promise.all(tilesAround(place, how).map(read))).flat(),
      how,
    );
  const isClose = (part: Named): boolean => distanceM(place, part) <= CLOSE_M;
  const around = await look(AROUND);
  const [first] = around;
  if (first === undefined) return null;
  if (first.isPart && isClose(first)) return withTown(first, around);
  const isInTown =
    first.isPart ||
    (first.reach >= TOWN_M && distanceM(place, first) <= first.reach);
  const part = isInTown
    ? (await look(INSIDE)).find((named) => named.isPart && isClose(named))
    : undefined;
  if (part !== undefined) return withTown(part, around);
  // The town the nearest part is in, and not the nearest town: that can be the next one.
  return (first.isPart ? (townOf(first, around) ?? first) : first).name;
}

function withTown(part: Named, around: readonly Named[]): string {
  const town = townOf(part, around);
  return town === null ? part.name : `${part.name}, ${town.name}`;
}

let template: Promise<string> | null = null;

async function address(): Promise<string> {
  const response = await fetch(BASEMAP.url ?? "");
  if (!response.ok) throw new Error(`tiles: ${response.status}`);
  const { tiles } = (await response.json()) as { tiles: string[] };
  return tiles[0] ?? "";
}

/** The name of where a place is, or null when it has none. Rejects when that can't be found out now. */
export async function nearby(place: LatLng): Promise<string | null> {
  template ??= address();
  try {
    const pattern = await template;
    return await nameOf(place, async (tile) => {
      const url = pattern
        .replace("{z}", String(tile.z))
        .replace("{x}", String(tile.x))
        .replace("{y}", String(tile.y));
      const response = await fetch(url);
      // Nothing is drawn there. Any other failure would name the wrong place.
      if (response.status === 404) return [];
      if (!response.ok) throw new Error(`tiles: ${response.status}`);
      return placesIn(await response.arrayBuffer(), tile);
    });
  } catch (error) {
    template = null;
    throw error;
  }
}
