/**
 * The session's stored destination: the one location that outlives its writer.
 *
 * Everything else a session holds about where people are going was derived on
 * each device from whoever was still reporting — and a position is deleted the
 * moment its connection drops (`presence-rtdb.ts`). Tapping Navigate hands the
 * screen to another app, the browser's socket closes behind it, and the person
 * who stayed was left with no midpoint, no routes and "Waiting for others to
 * join" about someone already on their way.
 *
 * So the point people set off for is written down:
 * `sessions/{code}/destination: { lat, lng, ts, by }`. Any slot holder of a
 * fresh session may set, replace or clear it; only slot holders may read it;
 * `by` is the writer's slot key, which is how the rule finds the holder
 * without matching keys. It is the session's, not a participant's, so nothing
 * removes it when its writer disconnects — which is the point.
 */
import { onValue, ref, remove, serverTimestamp, set } from "firebase/database";
import type { Database } from "firebase/database";
import { ok, err } from "../../../core/dag/result";
import type { Result } from "../../../core/dag/result";
import { classifyThrown } from "../../../core/dag/errors";
import type { ResourceError } from "../../../core/dag/errors";
import type { LatLng } from "./geo-math";
import { MAX_PARTICIPANTS } from "./participant-config";
import type { ParticipantIndex } from "./participant-config";

export interface StoredDestination {
  readonly point: LatLng;
  /** Whose tap stored it; `null` when the record names no slot we know. */
  readonly by: ParticipantIndex | null;
}

export interface DestinationStore {
  /**
   * Follow the stored destination. `onChange(null)` means none is stored.
   * `onError` is a refused or cancelled listener; the caller decides what a
   * session without this field looks like.
   *
   * @returns the unsubscribe.
   */
  readonly watch: (
    code: string,
    onChange: (destination: StoredDestination | null) => void,
    onError: (error: unknown) => void,
  ) => () => void;
  readonly write: (
    code: string,
    slot: ParticipantIndex,
    point: LatLng,
  ) => Promise<Result<void, ResourceError>>;
  readonly clear: (code: string) => Promise<Result<void, ResourceError>>;
}

/** How RTDB words a rules denial in a rejected write. */
const PERMISSION_DENIED = /permission[_ ]denied/i;

/** A rules denial is an answer, not an outage — as in `presence-rtdb.ts`. */
function classifyWrite(thrown: unknown): ResourceError {
  const failure = classifyThrown(thrown);
  return failure.kind === "NETWORK" && PERMISSION_DENIED.test(failure.detail)
    ? { kind: "DENIED", detail: failure.detail }
    : failure;
}

export function destinationPath(code: string): string {
  return `sessions/${code}/destination`;
}

function isCoordinate(value: unknown, limit: number): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) <= limit
  );
}

/**
 * Read a snapshot as a destination, or as none.
 *
 * The rules bound these numbers and so does this: a snapshot is untrusted
 * input, and a point outside the globe would go straight to the camera and
 * the Directions request.
 */
export function parseDestination(raw: unknown): StoredDestination | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (!isCoordinate(record.lat, 90) || !isCoordinate(record.lng, 180)) {
    return null;
  }
  const slot = typeof record.by === "string" ? Number(record.by) : Number.NaN;
  return {
    point: { lat: record.lat, lng: record.lng },
    by:
      Number.isInteger(slot) && slot >= 0 && slot < MAX_PARTICIPANTS
        ? (slot as ParticipantIndex)
        : null,
  };
}

export function createDestinationStore(db: Database): DestinationStore {
  return {
    watch: (code, onChange, onError) =>
      onValue(
        ref(db, destinationPath(code)),
        (snapshot) => onChange(parseDestination(snapshot.val())),
        onError,
      ),

    write: async (code, slot, point) => {
      try {
        // The server stamps the time, as it does every other timestamp here:
        // the rules require `ts` to equal their `now`.
        await set(ref(db, destinationPath(code)), {
          lat: point.lat,
          lng: point.lng,
          ts: serverTimestamp(),
          by: String(slot),
        });
        return ok(undefined);
      } catch (thrown) {
        return err(classifyWrite(thrown));
      }
    },

    clear: async (code) => {
      try {
        await remove(ref(db, destinationPath(code)));
        return ok(undefined);
      } catch (thrown) {
        return err(classifyWrite(thrown));
      }
    },
  };
}
