/**
 * The areas no meeting point may lie in: the owner's rule of 2026-12-27, and
 * everything outside the covered area.
 *
 * Which areas those are is the file's business and not this module's. The file
 * belongs to the fair point service, which keeps its own points out of the
 * same areas, so there is one line and not two. It already holds the margin.
 * Contract: docs/designs/2026-12-27-keep-out-areas.md
 *
 * CRS: WGS84 (EPSG:4326) decimal degrees. GeoJSON puts longitude first.
 */
import type { LatLng } from "./geo";

type Position = readonly [lng: number, lat: number];
type Ring = readonly Position[];

type Polygons = readonly (readonly Ring[])[];

export interface KeepOut {
  readonly polygons: Polygons;
  /** When given, everywhere outside these is kept out of as well. */
  readonly within?: Polygons;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPosition(value: unknown): value is Position {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const [lng, lat] = value as unknown[];
  return (
    typeof lng === "number" &&
    typeof lat === "number" &&
    Math.abs(lng) <= 180 &&
    Math.abs(lat) <= 90
  );
}

function readRing(value: unknown): Ring {
  if (!Array.isArray(value) || value.length < 4 || !value.every(isPosition)) {
    throw new Error("keep-out areas: a ring is not a list of positions");
  }
  const [first, last] = [value[0], value.at(-1)];
  if (first?.[0] !== last?.[0] || first?.[1] !== last?.[1]) {
    throw new Error("keep-out areas: a ring is not closed");
  }
  return value;
}

function readPolygon(value: unknown): readonly Ring[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("keep-out areas: a polygon has no rings");
  }
  return value.map(readRing);
}

/**
 * Read a GeoJSON collection of areas. It throws on anything that does not say
 * clearly which areas to keep out of: without them no point may be shown.
 */
export function readKeepOut(value: unknown): KeepOut {
  const features = isRecord(value) ? value.features : null;
  if (!Array.isArray(features) || features.length === 0) {
    throw new Error("keep-out areas: not a collection of areas");
  }
  const polygons = features.flatMap((feature: unknown) => {
    const geometry = isRecord(feature) ? feature.geometry : null;
    const { type, coordinates } = isRecord(geometry) ? geometry : {};
    if (type === "Polygon") return [readPolygon(coordinates)];
    if (
      type === "MultiPolygon" &&
      Array.isArray(coordinates) &&
      coordinates.length > 0
    ) {
      return coordinates.map(readPolygon);
    }
    throw new Error("keep-out areas: a feature is not an area");
  });
  return { polygons };
}

/**
 * What may lie nowhere but in the areas of one file, and there not in those of
 * another. Neither file says enough alone: the covered area has the kept-out
 * ones in it.
 */
export function readCovered(within: unknown, keepOut: unknown): KeepOut {
  return { ...readKeepOut(keepOut), within: readKeepOut(within).polygons };
}

/** Even-odd ray casting over all rings together, so a hole counts as outside. */
function holds(rings: readonly Ring[], { lat, lng }: LatLng): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 1; i < ring.length; i++) {
      const [a, b] = [ring[i - 1], ring[i]];
      if (a === undefined || b === undefined) continue;
      // Half-open in latitude, so that a shared corner counts once.
      if (a[1] > lat === b[1] > lat) continue;
      const crossing = a[0] + ((lat - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
      if (lng < crossing) inside = !inside;
    }
  }
  return inside;
}

/** Whether a place lies in an area to keep out of, or outside the one to stay in. */
export function isKeptOut(
  { polygons, within }: KeepOut,
  place: LatLng,
): boolean {
  const isIn = (areas: Polygons) => areas.some((rings) => holds(rings, place));
  return isIn(polygons) || (within !== undefined && !isIn(within));
}
