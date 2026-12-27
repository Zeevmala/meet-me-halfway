/**
 * Asks the fair point service where these people should meet.
 *
 * The service is a separate one with its own contract (version 1): it takes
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
import type { Meeting, Origin, TravelTime } from "./core/types";

export interface FairPointConfig {
  readonly url: string;
  readonly token: string;
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 5000;

/** The service this Worker is configured with, or null when there is none. */
export function fairPointConfig(env: {
  readonly FAIR_POINT_URL?: string;
  readonly FAIR_POINT_TOKEN?: string;
}): FairPointConfig | null {
  const { FAIR_POINT_URL: url, FAIR_POINT_TOKEN: token } = env;
  if (url === undefined || url === "") return null;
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
    const response = await fetchFn(`${config.url}/v1/fair-point`, {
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
        ...(current === null
          ? {}
          : { current: { lat: current.lat, lng: current.lng } }),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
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
