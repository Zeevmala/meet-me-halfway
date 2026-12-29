/**
 * Asks the fair point service where these people should meet, and which places
 * are close to that point.
 *
 * The service is a separate one with its own contracts (version 1): it takes
 * ids, places and travel modes, and never a name or a session code. Anything
 * it says that this file does not understand counts as no answer.
 *
 * It remembers nothing between questions, so the point on the screen is sent
 * along as `current`. It gives that point back, with fresh times, unless
 * another one is clearly better: a phone's drifting location then doesn't
 * make the marker jump.
 *
 * CRS: WGS84 (EPSG:4326) decimal degrees both ways.
 */
import type { LatLng } from "./core/geo";
import { isPlaceId } from "./core/protocol";
import {
  LIMITS,
  PLACE_KINDS,
  type Meeting,
  type NearbyPlace,
  type Origin,
  type PlaceKind,
  type TravelTime,
} from "./core/types";

export interface FairPointConfig {
  readonly url: string;
  readonly token: string;
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 5000;

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

/** Locations and the token travel to it, so only encrypted, or not off this machine. */
function isSafe(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { protocol, hostname } = new URL(address);
  return (
    protocol === "https:" ||
    (protocol === "http:" && LOCAL_HOSTS.includes(hostname))
  );
}

/** The service this Worker is configured with, or null when there is none or its address is not safe. */
export function fairPointConfig(env: {
  readonly FAIR_POINT_URL?: string;
  readonly FAIR_POINT_TOKEN?: string;
}): FairPointConfig | null {
  const { FAIR_POINT_URL: url, FAIR_POINT_TOKEN: token } = env;
  if (url === undefined || url === "") return null;
  if (!isSafe(url)) {
    console.error("FAIR_POINT_URL is not an https address, so it is not used");
    return null;
  }
  return { url: url.replace(/\/+$/, ""), token: token ?? "" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWithin(value: unknown, limit: number): value is number {
  return typeof value === "number" && Math.abs(value) <= limit;
}

function readPoint(
  body: unknown,
  origins: readonly Origin[],
  current: LatLng | null,
  now: number,
): Meeting | null {
  if (!isRecord(body) || body.v !== 1 || body.basis !== "free-flow") {
    return null;
  }
  const { point, people } = body;
  if (!isRecord(point) || !Array.isArray(people)) return null;
  const { lat, lng } = point;
  if (!isWithin(lat, 90) || !isWithin(lng, 180)) return null;
  const times: TravelTime[] = [];
  for (const { id, mode } of origins) {
    const person = people.find(
      (entry: unknown) => isRecord(entry) && entry.id === id,
    ) as Record<string, unknown> | undefined;
    const seconds = person?.seconds;
    if (
      typeof seconds !== "number" ||
      !Number.isFinite(seconds) ||
      seconds < 0
    ) {
      return null;
    }
    times.push({ memberId: id, mode, seconds });
  }
  // A kept point stays the very numbers the phones hold, whatever rounding it
  // went through: a proposal is matched to the point by them.
  const place = body.kept === true && current !== null ? current : { lat, lng };
  return {
    kind: "point",
    lat: place.lat,
    lng: place.lng,
    basis: "free-flow",
    times,
    at: now,
  };
}

const NAME_LENGTH = 120;
const QUERY_LENGTH = 300;

/** A name or a search text as it can be shown: without line breaks and the like, and never empty. */
function readText(value: unknown, length: number): string | null {
  if (typeof value !== "string") return null;
  // A half of a surrogate pair can't be put in a web address.
  const text = value
    .replace(/\p{Cs}/gu, "\ufffd")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim();
  return text === "" ? null : [...text].slice(0, length).join("");
}

function readLatLng(value: unknown): LatLng | null {
  if (!isRecord(value)) return null;
  const { lat, lng } = value;
  return isWithin(lat, 90) && isWithin(lng, 180) ? { lat, lng } : null;
}

function readPlace(
  value: unknown,
  origins: readonly Origin[],
): NearbyPlace | null {
  if (!isRecord(value) || !isPlaceId(value.id)) return null;
  const door = readLatLng(value);
  const stop = readLatLng(value.stop);
  const mapsQuery = readText(value.mapsQuery, QUERY_LENGTH);
  if (door === null || stop === null || mapsQuery === null) return null;
  const { people } = value;
  if (!Array.isArray(people)) return null;
  const costs = origins.flatMap(({ id }) => {
    const person: unknown = people.find(
      (entry: unknown) => isRecord(entry) && entry.id === id,
    );
    const extra = isRecord(person) ? person.extraSeconds : null;
    return typeof extra === "number" && Number.isFinite(extra)
      ? [{ memberId: id, extraSeconds: extra }]
      : [];
  });
  if (costs.length !== origins.length) return null;
  return {
    id: value.id,
    kind: (PLACE_KINDS as readonly unknown[]).includes(value.kind)
      ? (value.kind as PlaceKind)
      : "place",
    name: readText(value.name, NAME_LENGTH),
    localName: readText(value.localName, NAME_LENGTH),
    lat: door.lat,
    lng: door.lng,
    stop,
    mapsQuery,
    costs,
  };
}

/** The places in an answer for this point. One that can't be read is left out; an answer that isn't one is null. */
function readPlaces(
  body: unknown,
  point: LatLng,
  origins: readonly Origin[],
): readonly NearbyPlace[] | null {
  if (!isRecord(body) || body.v !== 1 || body.basis !== "free-flow") {
    return null;
  }
  const echoed = readLatLng(body.point);
  if (echoed?.lat !== point.lat || echoed.lng !== point.lng) return null;
  if (!Array.isArray(body.places)) return null;
  const places = new Map<string, NearbyPlace>();
  for (const value of body.places) {
    const place = readPlace(value, origins);
    if (place !== null && !places.has(place.id)) places.set(place.id, place);
  }
  return [...places.values()].slice(0, LIMITS.places);
}

function readRefusal(
  body: unknown,
  origins: readonly Origin[],
  now: number,
): Meeting | null {
  if (!isRecord(body)) return null;
  if (body.error === "no-fair-point") {
    return { kind: "none", reason: "no-fair-point", memberId: null, at: now };
  }
  if (body.error === "outside-area") {
    const who = origins.find(({ id }) => id === body.id);
    return {
      kind: "none",
      reason: "outside-area",
      memberId: who?.id ?? null,
      at: now,
    };
  }
  return null;
}

/** Put one question to the service. */
function ask(
  path: string,
  origins: readonly Origin[],
  about: object,
  config: FairPointConfig,
  fetchFn: Fetch,
): Promise<Response> {
  return fetchFn(`${config.url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.token}`,
    },
    body: JSON.stringify({
      people: origins.map(({ id, lat, lng, mode }) => ({
        id,
        lat,
        lng,
        mode,
      })),
      ...about,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/**
 * A fair point, or the reason there is none, or null when the service could
 * not say. `current` is the point to hold still if it is still fair, or null
 * to look afresh. Never throws.
 */
export async function findMeeting(
  origins: readonly Origin[],
  current: LatLng | null,
  now: number,
  config: FairPointConfig | null,
  fetchFn: Fetch,
): Promise<Meeting | null> {
  if (config === null) return null;
  try {
    const about =
      current === null
        ? {}
        : { current: { lat: current.lat, lng: current.lng } };
    const response = await ask(
      "/v1/fair-point",
      origins,
      about,
      config,
      fetchFn,
    );
    if (response.status !== 200 && response.status !== 422) return null;
    const body: unknown = await response.json();
    return response.status === 200
      ? readPoint(body, origins, current, now)
      : readRefusal(body, origins, now);
  } catch {
    // Unreachable, too slow, or not JSON: all of them are "could not say".
    return null;
  }
}

/** The places beside this point, which are often none, or null when the service could not say. Never throws. */
export async function findPlaces(
  origins: readonly Origin[],
  { lat, lng }: LatLng,
  config: FairPointConfig | null,
  fetchFn: Fetch,
): Promise<readonly NearbyPlace[] | null> {
  if (config === null) return null;
  const point = { lat, lng };
  try {
    const response = await ask(
      "/v1/places",
      origins,
      { point },
      config,
      fetchFn,
    );
    // A service from before there were places. Asking again would not help.
    if (response.status === 404) return [];
    if (response.status !== 200) return null;
    return readPlaces(await response.json(), point, origins);
  } catch {
    return null;
  }
}
