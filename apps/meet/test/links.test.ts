import { describe, expect, it } from "vitest";
import { directionsTo } from "../src/directions";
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
