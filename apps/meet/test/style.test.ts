import {
  createExpression,
  validateStyleMin,
} from "@maplibre/maplibre-gl-style-spec";
import type { StyleSpecification } from "maplibre-gl";
import { describe, expect, it } from "vitest";
import { MAP_STYLE, NAME, townFilters } from "../src/map/style";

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

describe("a name on the map", () => {
  const written = (properties: Record<string, string>): unknown => {
    const made = createExpression(NAME, "text-field");
    if (made.result === "error") throw new Error(JSON.stringify(made.value));
    return made.value.evaluate({ zoom: 14 }, { type: "Point", properties });
  };

  it("is the English one where there is one", () => {
    expect(
      written({
        name: "חיפה",
        "name:latin": "hyph",
        "name:en": "Haifa",
      }),
    ).toBe("Haifa");
  });

  it("is the local one when that is in Latin letters", () => {
    expect(written({ name: "Rue Pasteur", "name:latin": "Rue Pasteur" })).toBe(
      "Rue Pasteur",
    );
  });

  it("is left out when only a machine's spelling is left", () => {
    expect(
      written({ name: "נתיבי המחירים", "name:latin": "ntyby hmhyrym" }),
    ).toBe("");
    expect(written({ name: "נתיבי המחירים" })).toBe("");
  });

  it("is written this way in every layer that names a place, a street or the sea", () => {
    const named = MAP_STYLE.layers.flatMap((layer) =>
      layer.type === "symbol" && JSON.stringify(layer.layout).includes("name")
        ? [layer.layout?.["text-field"]]
        : [],
    );
    expect(named.length).toBeGreaterThan(3);
    for (const field of named) expect(field).toEqual(NAME);
  });
});
