import { validateStyleMin } from "@maplibre/maplibre-gl-style-spec";
import type { StyleSpecification } from "maplibre-gl";
import { describe, expect, it } from "vitest";
import { MAP_STYLE, townFilters } from "../src/map/style";

// CRS: WGS84, [lng, lat].
const TEL_AVIV: [number, number] = [34.7818, 32.0853];
const HAIFA: [number, number] = [34.9896, 32.794];

describe("the map's style", () => {
  it("is a valid one", () => {
    expect(validateStyleMin(MAP_STYLE)).toEqual([]);
  });

  it("stays valid with the towns named beside the marks", () => {
    for (const marks of [[], [TEL_AVIV], [TEL_AVIV, HAIFA]]) {
      const filters = new Map(townFilters(marks, 5000));
      const layers = MAP_STYLE.layers.map((layer) => {
        const filter = filters.get(layer.id);
        filters.delete(layer.id);
        return filter === undefined ? layer : { ...layer, filter };
      });
      expect([...filters.keys()], "each is a layer of the style").toEqual([]);
      expect(
        validateStyleMin({ ...MAP_STYLE, layers } as StyleSpecification),
      ).toEqual([]);
    }
  });
});
