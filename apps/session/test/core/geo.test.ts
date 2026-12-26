import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { distanceM, sphericalMiddle } from "../../src/core/geo";

const TEL_AVIV = { lat: 32.0853, lng: 34.7818 };
const HAIFA = { lat: 32.794, lng: 34.9896 };

// CRS: WGS84 degrees over the whole globe, poles and antimeridian included.
const place = fc.record({
  lat: fc.double({ min: -90, max: 90, noNaN: true }),
  lng: fc.double({ min: -180, max: 180, noNaN: true }),
});

describe("distanceM", () => {
  it("measures Tel Aviv to Haifa", () => {
    // 81.2 km by the haversine formula on a sphere of 6,371,008.8 m.
    expect(distanceM(TEL_AVIV, HAIFA)).toBeGreaterThan(80_500);
    expect(distanceM(TEL_AVIV, HAIFA)).toBeLessThan(82_000);
  });

  it("is short across the antimeridian", () => {
    const west = { lat: 0, lng: 179.999 };
    const east = { lat: 0, lng: -179.999 };
    expect(distanceM(west, east)).toBeLessThan(250);
  });

  it("is symmetric, and zero for the same place", async () => {
    await fc.assert(
      fc.property(place, place, (a, b) => {
        expect(distanceM(a, b)).toBeCloseTo(distanceM(b, a), 3);
        expect(distanceM(a, a)).toBe(0);
      }),
      { seed: 42 },
    );
  });
});

describe("sphericalMiddle", () => {
  it("is as far from one person as from the other", async () => {
    await fc.assert(
      fc.property(place, place, (a, b) => {
        // Nearly opposite places have no single middle worth naming.
        fc.pre(distanceM(a, b) < 19_000_000);
        const middle = sphericalMiddle([a, b]);
        expect(middle).not.toBeNull();
        if (middle === null) return;
        expect(
          Math.abs(distanceM(middle, a) - distanceM(middle, b)),
        ).toBeLessThan(1);
        expect(distanceM(middle, a)).toBeLessThanOrEqual(
          distanceM(a, b) / 2 + 1,
        );
        expect(Math.abs(middle.lat)).toBeLessThanOrEqual(90);
        expect(Math.abs(middle.lng)).toBeLessThanOrEqual(180);
      }),
      { seed: 42 },
    );
  });

  it("does not depend on the order of the people", async () => {
    await fc.assert(
      fc.property(place, place, (a, b) => {
        fc.pre(distanceM(a, b) < 19_000_000);
        const one = sphericalMiddle([a, b]);
        const other = sphericalMiddle([b, a]);
        if (one === null || other === null) throw new Error("no middle");
        expect(distanceM(one, other)).toBeLessThan(0.01);
      }),
      { seed: 42 },
    );
  });

  it("stays near the antimeridian for people on both sides of it", () => {
    const middle = sphericalMiddle([
      { lat: 10, lng: 179 },
      { lat: 10, lng: -179 },
    ]);
    expect(Math.abs(middle?.lng ?? 0)).toBeCloseTo(180, 6);
  });

  it("is null for opposite places and for nobody", () => {
    expect(sphericalMiddle([])).toBeNull();
    expect(
      sphericalMiddle([
        { lat: 0, lng: 0 },
        { lat: 0, lng: 180 },
      ]),
    ).toBeNull();
  });
});
