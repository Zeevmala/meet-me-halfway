/**
 * The places offered beside the fair point, as pure functions of the record
 * and the time. The point comes first: nothing here moves it, and a list
 * belongs to one point and the people it was worked out for, or it is gone.
 * Design: docs/designs/2026-12-28-places-on-the-phone.md
 */
import { heldPoint, originsOf, samePeople } from "./meeting";
import {
  LIMITS,
  type Estimate,
  type MeetingPoint,
  type NearbyPlace,
  type NearPoint,
  type Origin,
  type SessionState,
} from "./types";

export interface PlacesQuestion {
  readonly point: MeetingPoint;
  readonly origins: readonly Origin[];
}

/** The point places may be offered beside: on the screens, by travel time, for the people as they are. */
function pointNow(state: SessionState): PlacesQuestion | null {
  if (state.destination !== null) return null;
  const origins = originsOf(state);
  const point = heldPoint(state.meeting, origins);
  return point === null || origins.length < 2 ? null : { point, origins };
}

/** Whether a list, or an answer that is still to become one, is for what is on the screens. */
export function isForNow(
  state: SessionState,
  { point, people }: Pick<NearPoint, "point" | "people">,
): boolean {
  const now = pointNow(state);
  return (
    now !== null &&
    now.point.lat === point.lat &&
    now.point.lng === point.lng &&
    samePeople(now.origins, people)
  );
}

/** What to ask places for now, or null when there is nothing to ask. Once for each point, and again a while after a failure. */
export function placesWanted(
  state: SessionState,
  now: number,
): PlacesQuestion | null {
  if (state.proposal !== null) return null;
  const { places } = state;
  if (places !== null && isForNow(state, places)) {
    const isDue = places.failed && now - places.at >= LIMITS.searchRetryMs;
    if (!isDue) return null;
  }
  return pointNow(state);
}

/** When a question about places that failed is due again, or null when nobody waits for its answer. */
export function placesDueAt(state: SessionState): number | null {
  if (state.places?.failed !== true) return null;
  const due = state.places.at + LIMITS.searchRetryMs;
  return placesWanted(state, due) === null ? null : due;
}

/**
 * Each person's time to a listed place: their time to the point now, and what
 * the place adds. The point's times are asked for again as people move, and
 * the list's are not.
 */
export function estimateAt(
  { basis, times }: Estimate,
  { costs }: Pick<NearbyPlace, "costs">,
): Estimate {
  return {
    basis,
    times: times.map((time) => {
      const cost = costs.find(({ memberId }) => memberId === time.memberId);
      return {
        ...time,
        seconds: Math.max(0, time.seconds + (cost?.extraSeconds ?? 0)),
      };
    }),
  };
}
