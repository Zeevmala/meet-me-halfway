/**
 * The little geometry the session needs.
 *
 * CRS: WGS84 (EPSG:4326) decimal degrees in and out, computed on a sphere of
 * the mean Earth radius. That is within 0.6% of the ellipsoid, which is far
 * finer than anything decided with it here.
 */
export interface LatLng {
  readonly lat: number;
  readonly lng: number;
}

const EARTH_RADIUS_M = 6_371_008.8;
const DEGREE = Math.PI / 180;

/** Great-circle distance in metres (haversine). */
export function distanceM(a: LatLng, b: LatLng): number {
  const sinLat = Math.sin(((b.lat - a.lat) * DEGREE) / 2);
  const sinLng = Math.sin(((b.lng - a.lng) * DEGREE) / 2);
  const h =
    sinLat * sinLat +
    Math.cos(a.lat * DEGREE) * Math.cos(b.lat * DEGREE) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * The middle of some places on the sphere: the direction of the sum of their
 * unit vectors. For two places it is halfway along the great circle between
 * them. Null for nobody, and for places that cancel out, such as opposite ones.
 */
export function sphericalMiddle(places: readonly LatLng[]): LatLng | null {
  let x = 0;
  let y = 0;
  let z = 0;
  for (const { lat, lng } of places) {
    x += Math.cos(lat * DEGREE) * Math.cos(lng * DEGREE);
    y += Math.cos(lat * DEGREE) * Math.sin(lng * DEGREE);
    z += Math.sin(lat * DEGREE);
  }
  if (Math.hypot(x, y, z) < 1e-9 * Math.max(1, places.length)) return null;
  return {
    lat: Math.atan2(z, Math.hypot(x, y)) / DEGREE,
    lng: Math.atan2(y, x) / DEGREE,
  };
}
