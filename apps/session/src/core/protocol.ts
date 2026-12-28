/**
 * Reads what a client sent. Anything that is not a version 1 message is
 * refused as a value, never thrown.
 *
 * CRS: positions and places are WGS84 (EPSG:4326) decimal degrees, latitude
 * within [-90, 90] and longitude within [-180, 180], both ends included.
 */
import { err, ok, type Result } from "./result";
import { isValidKey } from "./session-code";
import {
  LIMITS,
  TRAVEL_MODES,
  type ClientMessage,
  type ErrorCode,
  type TravelMode,
} from "./types";

type ParseError = Extract<ErrorCode, "bad-message" | "too-large">;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const ID_RE = /^[a-z][0-9]{1,12}$/;
/** The place service's own ids: "osm:n123", "overture:" and a UUID. */
const PLACE_ID_RE = /^[!-~]{1,80}$/;
// Control characters, and the line and paragraph separators.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const encoder = new TextEncoder();

/** A name as it is shown: trimmed, inner whitespace collapsed. Null if it is not a usable name. */
export function normalizeName(raw: string): string | null {
  if (CONTROL_RE.test(raw.replace(/\t/g, " "))) return null;
  const name = raw.trim().replace(/\s+/g, " ");
  const length = [...name].length;
  if (length < 1 || length > LIMITS.nameLength) return null;
  return name;
}

/** The form in which two names count as the same name. */
export function nameKey(name: string): string {
  return name.normalize("NFKC").toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMode(value: unknown): value is TravelMode {
  return (TRAVEL_MODES as readonly unknown[]).includes(value);
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_RE.test(value);
}

function isInRange(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
  );
}

function readLabel(value: unknown): Result<string | null, ParseError> {
  if (value === undefined) return ok(null);
  if (typeof value !== "string" || CONTROL_RE.test(value)) {
    return err("bad-message");
  }
  const label = value.trim();
  if ([...label].length > LIMITS.labelLength) return err("bad-message");
  return ok(label === "" ? null : label);
}

export function isPlaceId(value: unknown): value is string {
  return typeof value === "string" && PLACE_ID_RE.test(value);
}

/** The key in a connection's first text frame, or null if it isn't an `open` with one. */
export function parseOpening(data: string | null): string | null {
  if (data === null || data.length > LIMITS.messageBytes) return null;
  try {
    const value: unknown = JSON.parse(data);
    if (!isRecord(value) || value.t !== "open") return null;
    return typeof value.key === "string" && isValidKey(value.key)
      ? value.key
      : null;
  } catch {
    return null;
  }
}

/** Parse one WebSocket text frame. `null` stands for a binary frame. */
export function parseClientMessage(
  data: string | null,
): Result<ClientMessage, ParseError> {
  if (data === null) return err("bad-message");
  if (
    data.length > LIMITS.messageBytes ||
    encoder.encode(data).byteLength > LIMITS.messageBytes
  ) {
    return err("too-large");
  }
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return err("bad-message");
  }
  if (!isRecord(value)) return err("bad-message");

  switch (value.t) {
    case "join": {
      if (!isToken(value.token) || typeof value.name !== "string") break;
      const name = normalizeName(value.name);
      if (name === null) break;
      if (value.mode === undefined) {
        return ok({ t: "join", token: value.token, name });
      }
      if (!isMode(value.mode)) break;
      return ok({ t: "join", token: value.token, name, mode: value.mode });
    }
    case "resume": {
      if (!isToken(value.token)) break;
      if (value.lastSeq === undefined) {
        return ok({ t: "resume", token: value.token });
      }
      if (
        !Number.isSafeInteger(value.lastSeq) ||
        (value.lastSeq as number) < 0
      ) {
        break;
      }
      return ok({
        t: "resume",
        token: value.token,
        lastSeq: value.lastSeq as number,
      });
    }
    case "rejoin": {
      if (!isToken(value.token)) break;
      if (typeof value.memberId !== "string" || !ID_RE.test(value.memberId)) {
        break;
      }
      return ok({ t: "rejoin", token: value.token, memberId: value.memberId });
    }
    case "position": {
      if (
        !isInRange(value.lat, -90, 90) ||
        !isInRange(value.lng, -180, 180) ||
        !isInRange(value.accuracyM, 0, Number.MAX_VALUE)
      ) {
        break;
      }
      return ok({
        t: "position",
        lat: value.lat,
        lng: value.lng,
        accuracyM: value.accuracyM,
      });
    }
    case "stopSharing":
      return ok({ t: "stopSharing" });
    case "mode": {
      if (!isMode(value.mode)) break;
      return ok({ t: "mode", mode: value.mode });
    }
    case "propose": {
      if (!isInRange(value.lat, -90, 90) || !isInRange(value.lng, -180, 180)) {
        break;
      }
      const label = readLabel(value.label);
      if (!label.ok) break;
      const { placeId } = value;
      if (placeId !== undefined && !isPlaceId(placeId)) break;
      return ok({
        t: "propose",
        lat: value.lat,
        lng: value.lng,
        ...(label.value === null ? {} : { label: label.value }),
        ...(placeId === undefined ? {} : { placeId }),
      });
    }
    case "accept":
    case "withdraw": {
      if (
        typeof value.proposalId !== "string" ||
        !ID_RE.test(value.proposalId)
      ) {
        break;
      }
      return ok({ t: value.t, proposalId: value.proposalId });
    }
    case "unlock":
      return ok({ t: "unlock" });
    case "leave":
      return ok({ t: "leave" });
    case "end":
      return ok({ t: "end" });
    default:
      break;
  }
  return err("bad-message");
}
