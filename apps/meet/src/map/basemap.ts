/**
 * Where the basemap's tiles come from. This file is the whole of the choice:
 * any server of vector tiles in the OpenMapTiles schema fits the style, a
 * self-hosted file included. Licence, cost and risk are in
 * docs/designs/2026-12-26-two-person-midpoint.md.
 */
import type { VectorSourceSpecification } from "maplibre-gl";

export const BASEMAP: VectorSourceSpecification = {
  type: "vector",
  url: "https://tiles.openfreemap.org/planet",
  attribution:
    '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> ' +
    '<a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">© OpenMapTiles</a> ' +
    '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a>',
};
