import { describe, expect, it } from "vitest";
import { directionsTo, lookUp } from "../src/directions";
import { pathOf, readAddress, whatsAppUrl } from "../src/session/address";

const KEY = "abcDEF123_-abcDEF123_-";

function at(path: string) {
  const { pathname, hash } = new URL(path, "https://halfway.test");
  return readAddress({ pathname, hash });
}

describe("the shared link", () => {
  it("reads back what it wrote", () => {
    const address = { code: "ABCDEF", key: KEY };
    expect(at(pathOf(address))).toEqual(address);
    expect(at(`/m/abcdef/#${KEY}`)).toEqual(address);
  });

  it.each(["/", "/other", "/privacy.html"])("%s is the start page", (path) => {
    expect(at(path)).toBeNull();
  });

  it.each([
    "/m/",
    "/m/ABCDEF",
    "/m/ABCDEF#short",
    `/m/ABC#${KEY}`,
    `/m/ABCDE0#${KEY}`,
  ])("%s is a broken link", (path) => {
    expect(at(path)).toBe("broken");
  });

  it("goes to WhatsApp whole, key included", () => {
    const link = `https://halfway.test/m/ABCDEF#${KEY}`;
    const text = new URL(whatsAppUrl(link)).searchParams.get("text");
    expect(text).toContain(link);
  });
});

describe("directions", () => {
  it("take a car to the street a place is on, and the others to its door", () => {
    const door = { lat: 32.1, lng: 34.8 };
    const venue = { stop: { lat: 32.2, lng: 34.9 } };
    expect(directionsTo(door, "driving", venue).url).toContain(
      "ll=32.200000,34.900000",
    );
    for (const mode of ["cycling", "walking"] as const) {
      expect(directionsTo(door, mode, venue).url).toContain(
        "destination=32.100000,34.800000",
      );
    }
  });

  it("look a place up by its own words, whatever is in them", () => {
    const mapsQuery = "קפה & co, חדרה #1";
    const { searchParams, hash } = new URL(lookUp({ mapsQuery }));
    expect(searchParams.get("query")).toBe(mapsQuery);
    expect(hash).toBe("");
  });

  const place = { lat: 32.44123456, lng: 0.0000001 };
  it("go to Waze for a car and to Google Maps for the others", () => {
    expect(directionsTo(place, "driving")).toEqual({
      app: "Waze",
      url: "https://waze.com/ul?ll=32.441235,0.000000&navigate=yes",
    });
    expect(directionsTo(place, "cycling").url).toContain(
      "destination=32.441235,0.000000&travelmode=bicycling",
    );
    expect(directionsTo(place, "walking").url).toContain("travelmode=walking");
  });
});
