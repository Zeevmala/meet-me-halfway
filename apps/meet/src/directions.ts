/**
 * Hands the agreed place to a navigation app. Waze routes cars only, so
 * cycling and walking go to Google Maps.
 *
 * CRS: WGS84 (EPSG:4326), latitude first in both apps' addresses.
 */
import type { TravelMode, Venue } from "./session/protocol";

export interface Directions {
  readonly app: string;
  readonly url: string;
}

interface LatLng {
  readonly lat: number;
  readonly lng: number;
}

/** A car goes to the street a place is on, and everyone else to its door. */
export function directionsTo(
  door: LatLng,
  mode: TravelMode,
  venue: Pick<Venue, "stop"> | null = null,
): Directions {
  const { lat, lng } = mode === "driving" && venue ? venue.stop : door;
  // Six decimals is about ten centimetres, and never the "1e-7" form.
  const place = `${lat.toFixed(6)},${lng.toFixed(6)}`;
  if (mode === "driving") {
    return {
      app: "Waze",
      url: `https://waze.com/ul?ll=${place}&navigate=yes`,
    };
  }
  const by = mode === "cycling" ? "bicycling" : "walking";
  return {
    app: "Google Maps",
    url: `https://www.google.com/maps/dir/?api=1&destination=${place}&travelmode=${by}`,
  };
}

/** The place in Google Maps, which has its opening hours, its photos and what people say of it. */
export function lookUp({ mapsQuery }: Pick<Venue, "mapsQuery">): string {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(mapsQuery)}`;
}
