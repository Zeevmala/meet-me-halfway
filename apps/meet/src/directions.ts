/**
 * Hands the agreed place to a navigation app. Waze routes cars only, so
 * cycling and walking go to Google Maps.
 *
 * CRS: WGS84 (EPSG:4326), latitude first in both apps' addresses.
 */
import type { TravelMode } from "./session/protocol";

export interface Directions {
  readonly app: string;
  readonly url: string;
}

export function directionsTo(
  { lat, lng }: { readonly lat: number; readonly lng: number },
  mode: TravelMode,
): Directions {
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
