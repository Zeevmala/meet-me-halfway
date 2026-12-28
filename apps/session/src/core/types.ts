/**
 * Session state and wire protocol, version 1.
 * Design: docs/designs/2026-12-23-rebuild-session-object.md, extended by
 * docs/designs/2026-12-26-two-person-midpoint.md,
 * docs/designs/2026-12-27-ready-for-two-phones.md and
 * docs/designs/2026-12-28-places-on-the-phone.md
 *
 * CRS: every `lat`/`lng` pair is WGS84 (EPSG:4326) decimal degrees.
 * Every time is milliseconds since the epoch on the session object's clock.
 */

export const PROTOCOL_VERSION = 1;

export const LIMITS = {
  members: 5,
  rejoinTokens: 3,
  nameLength: 24,
  labelLength: 80,
  messageBytes: 2048,
  connections: 16,
  lifetimeMs: 24 * 60 * 60 * 1000,
  /** Wait this long after a failed search before asking again. */
  searchRetryMs: 30 * 1000,
  /** Someone has to move this far before the point is looked for again: a share of the distance apart, within two bounds in metres. */
  moveShare: 0.1,
  moveMinM: 50,
  moveMaxM: 300,
  /** Connections that have not shown the link's key yet, and how long they get. They never take a member's room. */
  strangers: 8,
  strangerMs: 10 * 1000,
  /** Messages on one connection. An open page sends one every few seconds. */
  messages: { burst: 30, perSecond: 1 },
  /** A connection that goes on after this many were dropped is closed. */
  dropped: 100,
  /** Searches for a point in one session, and as many questions about places. */
  searches: { burst: 5, perSecond: 0.2 },
  /** Places offered beside one point. */
  places: 6,
} as const;

/** WebSocket close codes the session object uses. */
export const CLOSE = {
  left: 4000,
  expired: 4001,
  ended: 4002,
  notFound: 4004,
  /** Closed to make room for a newer connection. Its member stays. */
  crowdedOut: 4008,
  /** No key came in time, or too many others waited too. It says nothing about the session, so a phone tries again. */
  noKey: 4006,
  tooMuch: 4029,
} as const;

export const TRAVEL_MODES = ["driving", "cycling", "walking"] as const;
export type TravelMode = (typeof TRAVEL_MODES)[number];

/** A last known position. `accuracyM` is metres; `at` is when the object received it. */
export interface Position {
  readonly lat: number;
  readonly lng: number;
  readonly accuracyM: number;
  readonly at: number;
}

export interface Place {
  readonly lat: number;
  readonly lng: number;
  readonly label: string | null;
}

/** One person's travel time to a point, in the mode it was worked out for. */
export interface TravelTime {
  readonly memberId: string;
  readonly mode: TravelMode;
  readonly seconds: number;
}

/**
 * How a point was found. `free-flow`: fair by travel time, without traffic.
 * `straight-line`: the stand-in, the middle by distance, which is not
 * travel-time fair and carries no times.
 */
export type Basis = "free-flow" | "straight-line";

export interface Estimate {
  readonly basis: Basis;
  readonly times: readonly TravelTime[];
}

export interface MeetingPoint extends Estimate {
  readonly kind: "point";
  readonly lat: number;
  readonly lng: number;
  readonly at: number;
}

export interface NoMeeting {
  readonly kind: "none";
  /** `not-yet`: the service could not say, and there is no stand-in to show meanwhile. */
  readonly reason: "outside-area" | "no-fair-point" | "not-yet";
  /** Whose location is outside the covered area. */
  readonly memberId: string | null;
  readonly at: number;
}

export type Meeting = MeetingPoint | NoMeeting;

/** Where one person is and how they travel, as asked about. */
export interface Origin {
  readonly id: string;
  readonly lat: number;
  readonly lng: number;
  readonly mode: TravelMode;
}

/** The last question put to the fair point service that got an answer or failed. */
export interface Asked {
  readonly origins: readonly Origin[];
  readonly at: number;
  readonly failed: boolean;
}

export const PLACE_KINDS = [
  "cafe",
  "restaurant",
  "bar",
  "park",
  "beach",
  "viewpoint",
  "square",
  "bench",
  "parking",
  "station",
  "mall",
  "fuel",
] as const;
/** `place` stands for a kind the service has and this version does not know. */
export type PlaceKind = (typeof PLACE_KINDS)[number] | "place";

/** What is known about a real place: a café, a bench, a car park. */
export interface Venue {
  readonly kind: PlaceKind;
  /** In English. Null when it has no such name. */
  readonly name: string | null;
  /** As it is on the sign. */
  readonly localName: string | null;
  /** On the street, where a car is sent. The place's own coordinates are its door. */
  readonly stop: { readonly lat: number; readonly lng: number };
  /** What to look for in Google Maps. */
  readonly mapsQuery: string;
}

/** A place offered beside the point. `id` is a key within one list, and means nothing later. */
export interface NearbyPlace extends Venue {
  readonly id: string;
  readonly lat: number;
  readonly lng: number;
  /** How much longer each person's trip is than to the point. Can be negative. */
  readonly costs: readonly {
    readonly memberId: string;
    readonly extraSeconds: number;
  }[];
}

/** The places found beside one point, for these people. An empty list is a normal answer. */
export interface NearPoint {
  readonly point: { readonly lat: number; readonly lng: number };
  readonly people: readonly {
    readonly id: string;
    readonly mode: TravelMode;
  }[];
  readonly at: number;
  readonly failed: boolean;
  readonly list: readonly NearbyPlace[];
}

export interface Proposal extends Place {
  readonly id: string;
  readonly by: string;
  readonly at: number;
  /** What was known about this place when it was proposed. Null when it was neither the current point nor a listed place. */
  readonly estimate: Estimate | null;
  /** The listed place it is. Null for a point on the map. */
  readonly venue: Venue | null;
}

export interface Destination extends Place {
  readonly proposedBy: string;
  readonly acceptedBy: string;
  readonly at: number;
  readonly estimate: Estimate | null;
  readonly venue: Venue | null;
}

export interface Member {
  readonly id: string;
  readonly name: string;
  readonly mode: TravelMode;
  readonly joinedAt: number;
  readonly rejoinedAt: number | null;
  readonly rejoinCount: number;
  readonly position: Position | null;
  /** The join token first, then at most `LIMITS.rejoinTokens` from rejoins. Never sent to anyone. */
  readonly tokens: readonly string[];
}

/** The durable record: everything the object stores for one session. */
export interface SessionState {
  readonly v: 1;
  readonly code: string;
  /** The link's secret. Never sent to a phone after the session is created. */
  readonly key: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly seq: number;
  readonly nextMemberNo: number;
  readonly members: readonly Member[];
  readonly meeting: Meeting | null;
  /** Never sent to anyone. */
  readonly asked: Asked | null;
  readonly places: NearPoint | null;
  readonly proposal: Proposal | null;
  readonly destination: Destination | null;
}

export type ErrorCode =
  | "bad-message"
  | "too-large"
  | "not-joined"
  | "session-full"
  | "name-taken"
  | "unknown-token"
  | "unknown-member"
  | "stale-proposal"
  | "own-proposal"
  | "slow-down"
  | "session-not-found";

/** The first thing said on a connection: the link's key. Nothing is answered before it but `session-not-found`. */
export interface Opening {
  readonly t: "open";
  readonly key: string;
}

export type ClientMessage =
  | {
      readonly t: "join";
      readonly token: string;
      readonly name: string;
      readonly mode?: TravelMode;
    }
  | { readonly t: "resume"; readonly token: string; readonly lastSeq?: number }
  | { readonly t: "rejoin"; readonly token: string; readonly memberId: string }
  | {
      readonly t: "position";
      readonly lat: number;
      readonly lng: number;
      readonly accuracyM: number;
    }
  | { readonly t: "stopSharing" }
  | { readonly t: "mode"; readonly mode: TravelMode }
  | {
      readonly t: "propose";
      readonly lat: number;
      readonly lng: number;
      readonly label?: string;
      /** The listed place this is, by its `id`. */
      readonly placeId?: string;
    }
  | { readonly t: "accept"; readonly proposalId: string }
  | { readonly t: "withdraw"; readonly proposalId: string }
  | { readonly t: "unlock" }
  | { readonly t: "leave" }
  /** Ends the session for everyone in it. */
  | { readonly t: "end" };

export interface SnapshotMember {
  readonly id: string;
  readonly name: string;
  readonly mode: TravelMode;
  readonly connected: boolean;
  readonly joinedAt: number;
  readonly rejoinedAt: number | null;
  readonly rejoinCount: number;
  readonly position: Position | null;
}

export interface Snapshot {
  readonly seq: number;
  readonly now: number;
  readonly code: string;
  readonly expiresAt: number;
  readonly members: readonly SnapshotMember[];
  readonly meeting: Meeting | null;
  /** Offered beside the point, in the order to show them. Often empty. */
  readonly places: readonly NearbyPlace[];
  readonly proposal: Proposal | null;
  readonly destination: Destination | null;
}

/** What a connection is told about each member before it speaks for one. */
export interface RosterEntry {
  readonly id: string;
  readonly name: string;
}

export type ServerMessage =
  | {
      readonly t: "hello";
      readonly v: typeof PROTOCOL_VERSION;
      readonly roster: readonly RosterEntry[];
      readonly full: boolean;
    }
  | {
      readonly t: "welcome";
      readonly memberId: string;
      readonly serverBehind: boolean;
      readonly snapshot: Snapshot;
    }
  | ({ readonly t: "snapshot" } & Snapshot)
  | { readonly t: "error"; readonly code: ErrorCode }
  | { readonly t: "left" }
  | { readonly t: "expired" }
  | { readonly t: "ended" };
