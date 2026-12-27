import { describe, expect, it } from "vitest";
import {
  nameKey,
  normalizeName,
  parseClientMessage,
  parseOpening,
} from "../../src/core/protocol";
import { token } from "./sim";

function parse(value: unknown) {
  return parseClientMessage(JSON.stringify(value));
}

describe("parseClientMessage", () => {
  it("accepts each message of version 1", () => {
    const messages = [
      { t: "join", token: token(1), name: "Dana" },
      { t: "join", token: token(1), name: "Dana", mode: "cycling" },
      { t: "resume", token: token(1) },
      { t: "resume", token: token(1), lastSeq: 7 },
      { t: "rejoin", token: token(1), memberId: "m2" },
      { t: "position", lat: 32.08, lng: 34.78, accuracyM: 5 },
      { t: "stopSharing" },
      { t: "mode", mode: "walking" },
      { t: "propose", lat: 32.08, lng: 34.78 },
      { t: "propose", lat: 32.08, lng: 34.78, label: "The bench" },
      { t: "propose", lat: 32.08, lng: 34.78, placeId: "osm:n123" },
      { t: "accept", proposalId: "p4" },
      { t: "unlock" },
      { t: "leave" },
    ];
    for (const message of messages) {
      expect(parse(message)).toEqual({ ok: true, value: message });
    }
  });

  it("keeps only the fields it knows", () => {
    expect(parse({ t: "leave", extra: 1 })).toEqual({
      ok: true,
      value: { t: "leave" },
    });
  });

  it("normalises a name and a label", () => {
    expect(
      parse({ t: "join", token: token(1), name: "  Dana \t Levi " }),
    ).toEqual({
      ok: true,
      value: { t: "join", token: token(1), name: "Dana Levi" },
    });
    expect(parse({ t: "propose", lat: 1, lng: 2, label: "   " })).toEqual({
      ok: true,
      value: { t: "propose", lat: 1, lng: 2 },
    });
  });

  // CRS: WGS84 degrees. The bounds are part of the protocol.
  it("accepts the poles and the antimeridian and nothing beyond them", () => {
    for (const [lat, lng] of [
      [90, 180],
      [-90, -180],
      [0, 0],
    ]) {
      expect(parse({ t: "position", lat, lng, accuracyM: 0 }).ok).toBe(true);
    }
    for (const [lat, lng] of [
      [90.0001, 0],
      [-90.0001, 0],
      [0, 180.0001],
      [0, -180.0001],
    ]) {
      expect(parse({ t: "position", lat, lng, accuracyM: 0 }).ok).toBe(false);
    }
  });

  it("refuses what is not a message", () => {
    const bad: unknown[] = [
      null,
      7,
      "leave",
      [],
      {},
      { t: "fly" },
      { t: "join", token: token(1) },
      { t: "join", token: "short", name: "Dana" },
      { t: "join", token: token(1) + "=", name: "Dana" },
      { t: "join", token: token(1), name: "" },
      { t: "join", token: token(1), name: "x".repeat(25) },
      { t: "join", token: token(1), name: "Da\u0000na" },
      { t: "join", token: token(1), name: "Dana", mode: "flying" },
      { t: "resume", token: token(1), lastSeq: -1 },
      { t: "resume", token: token(1), lastSeq: 1.5 },
      { t: "rejoin", token: token(1), memberId: "" },
      { t: "rejoin", token: token(1), memberId: 2 },
      { t: "position", lat: 32, lng: 34 },
      { t: "position", lat: 32, lng: 34, accuracyM: -1 },
      { t: "position", lat: "32", lng: 34, accuracyM: 1 },
      { t: "position", lat: null, lng: 34, accuracyM: 1 },
      { t: "propose", lat: 32, lng: 34, label: "x".repeat(81) },
      { t: "propose", lat: 32, lng: 34, label: 5 },
      { t: "propose", lat: 32, lng: 34, placeId: "" },
      { t: "propose", lat: 32, lng: 34, placeId: "a b" },
      { t: "propose", lat: 32, lng: 34, placeId: "x".repeat(81) },
      { t: "accept" },
      { t: "accept", proposalId: "x".repeat(40) },
    ];
    for (const value of bad) {
      expect(parse(value), JSON.stringify(value)).toEqual({
        ok: false,
        error: "bad-message",
      });
    }
    expect(parseClientMessage("{")).toEqual({
      ok: false,
      error: "bad-message",
    });
    expect(parseClientMessage(null)).toEqual({
      ok: false,
      error: "bad-message",
    });
    // JSON has no NaN or Infinity; 1e999 parses to Infinity.
    expect(
      parseClientMessage('{"t":"position","lat":1e999,"lng":0,"accuracyM":1}'),
    ).toEqual({ ok: false, error: "bad-message" });
  });

  it("refuses a message over the size limit before reading it", () => {
    expect(parse({ t: "leave", pad: "x".repeat(2100) })).toEqual({
      ok: false,
      error: "too-large",
    });
    // Compatibility: the limit is bytes, and these are three bytes each in UTF-8.
    expect(parse({ t: "leave", pad: "\u20ac".repeat(700) })).toEqual({
      ok: false,
      error: "too-large",
    });
  });
});

describe("names", () => {
  it("trims and collapses spaces, and counts characters, not UTF-16 units", () => {
    expect(normalizeName("  Dana   Levi ")).toBe("Dana Levi");
    expect(normalizeName("\u{1F600}".repeat(24))).toBe("\u{1F600}".repeat(24));
    expect(normalizeName("\u{1F600}".repeat(25))).toBeNull();
    expect(normalizeName("   ")).toBeNull();
    expect(normalizeName("a\nb")).toBeNull();
  });

  it("compares names without case, width or composition", () => {
    expect(nameKey("DANA")).toBe(nameKey("dana"));
    expect(nameKey("\uFF24ana")).toBe(nameKey("Dana"));
    expect(nameKey("Zoe\u0308")).toBe(nameKey("Zo\u00eb"));
    expect(nameKey("\u05D3\u05E0\u05D4")).not.toBe(nameKey("Dana"));
  });
});

describe("parseOpening", () => {
  const key = "Abc_-6789012345678901A";

  it("reads the link's key", () => {
    expect(parseOpening(JSON.stringify({ t: "open", key }))).toBe(key);
  });

  it.each([
    null,
    "",
    "ping",
    "null",
    "[]",
    key,
    JSON.stringify({ t: "open" }),
    JSON.stringify({ t: "open", key: 7 }),
    JSON.stringify({ t: "open", key: `${key}A` }),
    JSON.stringify({ t: "open", key: "" }),
    JSON.stringify({ t: "join", key }),
    JSON.stringify({ t: "open", key, more: "x".repeat(4096) }),
  ])("reads nothing in %s", (data) => {
    expect(parseOpening(data)).toBeNull();
  });
});
