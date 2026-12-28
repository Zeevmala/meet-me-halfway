/**
 * What the screen shows, as a pure function of what the session last said and
 * whether this phone has a location. The components draw this and decide
 * nothing.
 */
import type { LocationState } from "./location/locator";
import type { LinkState } from "./session/link";
import type {
  Basis,
  ErrorCode,
  Estimate,
  NearbyPlace,
  PlaceKind,
  RosterEntry,
  Snapshot,
  SnapshotMember,
  TravelMode,
  Venue,
} from "./session/protocol";

export interface Person {
  readonly id: string;
  readonly name: string;
  readonly isMe: boolean;
  readonly mode: TravelMode;
  /** Index into the people's palette. Stays with the person for the session. */
  readonly colour: number;
  readonly position: { readonly lat: number; readonly lng: number } | null;
  /** "25 min drive", or null when no time is known for what is shown. */
  readonly travel: string | null;
  /** Something to know about this person's place on the map. */
  readonly note: string | null;
  /** This place is where they were, and not where they are. */
  readonly away: boolean;
  /** This person was taken up from another browser not long ago. */
  readonly rejoined: string | null;
}

export interface Target {
  readonly lat: number;
  readonly lng: number;
  readonly agreed: boolean;
  /** The real place it is, or null for a point on the map. */
  readonly venue: Venue | null;
}

/** A place offered beside the midpoint. */
export interface Offer {
  readonly place: NearbyPlace;
  /** What it adds to whose trip: "+3 min for Dana", or "No extra time". */
  readonly cost: string;
}

export type Status =
  | { readonly kind: "invite" }
  | { readonly kind: "location-asking" }
  | { readonly kind: "location-refused" }
  | { readonly kind: "location-missing" }
  | { readonly kind: "waiting-for-location"; readonly names: readonly string[] }
  | { readonly kind: "finding" }
  | { readonly kind: "point"; readonly lat: number; readonly lng: number }
  | { readonly kind: "asked-by-me"; readonly proposalId: string }
  | {
      readonly kind: "asked-by-other";
      readonly proposalId: string;
      readonly name: string;
    }
  | { readonly kind: "agreed"; readonly lat: number; readonly lng: number }
  | { readonly kind: "outside-area"; readonly name: string | null }
  | { readonly kind: "no-fair-point" }
  | { readonly kind: "not-yet" };

export interface MeetView {
  readonly screen: "meet";
  readonly online: boolean;
  /** Me first, then the others in the order they joined. */
  readonly people: readonly Person[];
  readonly target: Target | null;
  /** How the target was found. Null when there is none, or nothing is known about it. */
  readonly basis: Basis | null;
  readonly status: Status;
  /** Offered while the midpoint is up for a decision. Often none, and then nothing is said about it. */
  readonly offers: readonly Offer[];
}

export type View =
  | { readonly screen: "connecting" }
  | {
      readonly screen: "join";
      readonly roster: readonly RosterEntry[];
      readonly full: boolean;
      readonly refusal: ErrorCode | null;
    }
  | {
      readonly screen: "over";
      readonly reason: "left" | "ended" | "not-found";
    }
  | MeetView;

export const PALETTE_SIZE = 5;
const APPROXIMATE_M = 1000;
/** An open page sends its place every 30 seconds. Two missed in a row and it isn't live, whatever the socket says. */
const LIVE_MS = 75_000;
/** How long a rejoin stays on the person's row. */
const REJOINED_MS = 60 * 60 * 1000;
const NOUN: Record<TravelMode, string> = {
  driving: "drive",
  cycling: "ride",
  walking: "walk",
};

/** Whole minutes, and never none: "1 min", "25 min", "1 h 30 min". */
export function duration(seconds: number): string {
  const total = Math.max(1, Math.round(seconds / 60));
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours === 0) return `${minutes} min`;
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

const KIND: Record<PlaceKind, string> = {
  cafe: "Café",
  restaurant: "Restaurant",
  bar: "Bar",
  park: "Park",
  beach: "Beach",
  viewpoint: "Viewpoint",
  square: "Square",
  bench: "Bench",
  parking: "Parking lot",
  station: "Station",
  mall: "Mall",
  fuel: "Gas station",
  place: "Place",
};

export function kindOf({ kind }: Pick<Venue, "kind">): string {
  return KIND[kind];
}

/** Less than this is not a difference anyone notices, or free-flow times can tell. */
const NOTICEABLE_S = 30;

/** Who a place takes longer for, and by how much. */
export function costOf(
  { costs }: Pick<NearbyPlace, "costs">,
  people: readonly Pick<Person, "id" | "name" | "isMe">[],
): string {
  const longer = people.flatMap(({ id, name, isMe }) => {
    const extra = costs.find(({ memberId }) => memberId === id)?.extraSeconds;
    return extra === undefined || extra < NOTICEABLE_S
      ? []
      : // Compatibility: isolated, so that a Hebrew name doesn't turn the minutes after it around.
        [{ time: duration(extra), who: isMe ? "you" : `\u2068${name}\u2069` }];
  });
  const [first] = longer;
  if (first === undefined) return "No extra time";
  if (
    longer.length > 1 &&
    longer.length === people.length &&
    longer.every(({ time }) => time === first.time)
  ) {
    return `+${first.time} for ${longer.length === 2 ? "both" : "everyone"}`;
  }
  return longer.map(({ time, who }) => `+${time} for ${who}`).join(", ");
}

export function ago(ms: number): string {
  if (ms < 60_000) return "just now";
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60
    ? `${minutes} min ago`
    : `${Math.floor(minutes / 60)} h ago`;
}

function rejoinedOn(
  { rejoinedAt, rejoinCount }: SnapshotMember,
  isMe: boolean,
  knownRejoins: number,
  now: number,
): string | null {
  if (rejoinedAt === null || now - rejoinedAt >= REJOINED_MS) return null;
  if (!isMe) return `Rejoined ${ago(now - rejoinedAt)}`;
  return rejoinCount > knownRejoins
    ? `Also opened in another browser ${ago(now - rejoinedAt)}`
    : null;
}

function personOf(
  member: SnapshotMember,
  { memberId: me, knownRejoins }: LinkState,
  estimate: Estimate | null,
  now: number,
): Person {
  const { position, connected } = member;
  const isMe = member.id === me;
  const away =
    !isMe && position !== null && (!connected || now - position.at >= LIVE_MS);
  const note =
    position === null
      ? "No location yet"
      : away
        ? `Last seen ${ago(now - position.at)}`
        : position.accuracyM > APPROXIMATE_M
          ? "Approximate location"
          : null;
  const time = estimate?.times.find(({ memberId }) => memberId === member.id);
  return {
    id: member.id,
    name: member.name,
    isMe,
    mode: member.mode,
    // Member ids are "m1", "m2" and so on, and are never used twice.
    colour: (Number(member.id.slice(1)) - 1) % PALETTE_SIZE,
    position: member.position && {
      lat: member.position.lat,
      lng: member.position.lng,
    },
    travel: time ? `${duration(time.seconds)} ${NOUN[time.mode]}` : null,
    note,
    away,
    rejoined: rejoinedOn(member, isMe, knownRejoins, now),
  };
}

function statusOf(
  { members, meeting, proposal, destination }: Snapshot,
  me: string | null,
  location: LocationState,
): Status {
  const nameOf = (id: string | null) =>
    members.find((member) => member.id === id)?.name ?? null;

  if (destination !== null) {
    return { kind: "agreed", lat: destination.lat, lng: destination.lng };
  }
  if (proposal !== null) {
    return proposal.by === me
      ? { kind: "asked-by-me", proposalId: proposal.id }
      : {
          kind: "asked-by-other",
          proposalId: proposal.id,
          name: nameOf(proposal.by) ?? "Someone",
        };
  }
  const placed = members.find(({ id }) => id === me)?.position != null;
  if (!placed) {
    if (location === "denied") return { kind: "location-refused" };
    if (location === "unavailable") return { kind: "location-missing" };
    if (members.length > 1) return { kind: "location-asking" };
  }
  if (members.length < 2) {
    return { kind: location === "denied" ? "location-refused" : "invite" };
  }
  const missing = members.filter(({ position }) => position === null);
  if (members.length - missing.length < 2) {
    return {
      kind: "waiting-for-location",
      names: missing.map(({ name }) => name),
    };
  }
  if (meeting === null) return { kind: "finding" };
  if (meeting.kind === "point") {
    return { kind: "point", lat: meeting.lat, lng: meeting.lng };
  }
  return meeting.reason === "outside-area"
    ? { kind: "outside-area", name: nameOf(meeting.memberId) }
    : { kind: meeting.reason };
}

/** What to show. `clock` is this phone's time, which moves on between snapshots. */
export function view(
  link: LinkState,
  location: LocationState,
  clock: number,
): View {
  const { phase, snapshot } = link;
  if (phase === "left" || phase === "ended" || phase === "not-found") {
    return { screen: "over", reason: phase };
  }
  if (phase === "choosing") {
    const { roster, full, refusal } = link;
    return { screen: "join", roster, full, refusal };
  }
  if (phase !== "in" || snapshot === null) return { screen: "connecting" };

  const { members, meeting, proposal, destination } = snapshot;
  // The session's time now: its clock when it spoke, and how long ago that was
  // here. The two clocks are never compared.
  const now = snapshot.now + Math.max(0, clock - link.snapshotAt);
  const point = meeting?.kind === "point" ? meeting : null;
  const place = destination ?? proposal ?? point;
  const estimate =
    destination !== null
      ? destination.estimate
      : proposal !== null
        ? proposal.estimate
        : point;
  // Minutes to an agreed place would be the ones from when it was agreed.
  const shownTimes = destination === null ? estimate : null;
  const me = link.memberId;
  const people = members.map((member) =>
    personOf(member, link, shownTimes, now),
  );
  const inOrder = [
    ...people.filter(({ isMe }) => isMe),
    ...people.filter(({ isMe }) => !isMe),
  ];
  const status = statusOf(snapshot, me, location);
  return {
    screen: "meet",
    online: link.online,
    people: inOrder,
    target: place && {
      lat: place.lat,
      lng: place.lng,
      agreed: destination !== null,
      venue: (destination ?? proposal)?.venue ?? null,
    },
    basis: estimate?.basis ?? null,
    status,
    offers:
      status.kind === "point"
        ? snapshot.places.map((place) => ({
            place,
            cost: costOf(place, inOrder),
          }))
        : [],
  };
}
