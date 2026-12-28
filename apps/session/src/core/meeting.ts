/**
 * When the session needs a fair point looked for, as a pure function of its
 * record and the time. Design: docs/designs/2026-12-26-two-person-midpoint.md
 */
import { distanceM } from "./geo";
import {
  LIMITS,
  type Meeting,
  type MeetingPoint,
  type Origin,
  type SessionState,
  type TravelMode,
} from "./types";

/** The members who have a position, in join order. */
export function originsOf(state: SessionState): Origin[] {
  return state.members.flatMap(({ id, mode, position }) =>
    position === null
      ? []
      : [{ id, lat: position.lat, lng: position.lng, mode }],
  );
}

interface Traveller {
  readonly id: string;
  readonly mode: TravelMode;
}

/** Whether two lists name the same people, travelling the same way. */
export function samePeople(
  a: readonly Traveller[],
  b: readonly Traveller[],
): boolean {
  return (
    a.length === b.length &&
    a.every((one) =>
      b.some((other) => other.id === one.id && other.mode === one.mode),
    )
  );
}

/**
 * The travel-time point already on the screen, if it was found for exactly
 * these people travelling this way. The stand-in is never one, and neither is
 * a point from before a mode change, a join or a leave.
 */
export function heldPoint(
  meeting: Meeting | null,
  origins: readonly Origin[],
): MeetingPoint | null {
  if (meeting?.kind !== "point" || meeting.basis !== "free-flow") return null;
  const timed = meeting.times.map(({ memberId, mode }) => ({
    id: memberId,
    mode,
  }));
  return samePeople(origins, timed) ? meeting : null;
}

/** How far someone has to move, in metres, before the point is looked for again. */
function moveThresholdM(origins: readonly Origin[]): number {
  let apart = 0;
  for (const a of origins) {
    for (const b of origins) apart = Math.max(apart, distanceM(a, b));
  }
  return Math.min(
    LIMITS.moveMaxM,
    Math.max(LIMITS.moveMinM, apart * LIMITS.moveShare),
  );
}

/** When a search that failed is due again, or null when nobody waits for one. */
export function searchDueAt(state: SessionState): number | null {
  if (state.asked?.failed !== true) return null;
  const due = state.asked.at + LIMITS.searchRetryMs;
  return searchWanted(state, due) === null ? null : due;
}

/** The people to find a fair point for now, or null when the one held stands. */
export function searchWanted(
  state: SessionState,
  now: number,
): readonly Origin[] | null {
  if (state.destination !== null) return null;
  const origins = originsOf(state);
  if (origins.length < 2) return null;
  const { asked } = state;
  if (asked === null || !samePeople(origins, asked.origins)) return origins;
  if (asked.failed) {
    return now - asked.at >= LIMITS.searchRetryMs ? origins : null;
  }
  const threshold = moveThresholdM(asked.origins);
  const moved = origins.some((origin) => {
    const before = asked.origins.find(({ id }) => id === origin.id);
    return before !== undefined && distanceM(before, origin) >= threshold;
  });
  return moved ? origins : null;
}
